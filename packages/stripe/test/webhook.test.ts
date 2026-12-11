import type { User } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import type Stripe from "stripe";
import { assert, describe, expect, vi } from "vitest";
import { stripe } from "../src";
import { stripeClient } from "../src/client";
import type { StripeOptions, Subscription } from "../src/types";
import {
	createPrice,
	createSubscription,
	createSubscriptionEvent,
	createSubscriptionItem,
} from "./_factories";
import { TEST_PRICES, test } from "./_fixtures";

const testUser = {
	email: "test@email.com",
	password: "password",
	name: "Test User",
};

describe("stripe webhook", () => {
	test("should handle subscription webhook events", async ({
		memory,
		stripeOptions,
	}) => {
		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(stripeOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		const { id: testReferenceId } = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "test@email.com",
			},
		});
		const { id: testSubscriptionId } = await testCtx.adapter.create({
			model: "subscription",
			data: {
				referenceId: testReferenceId,
				stripeCustomerId: "cus_mock123",
				status: "active",
				plan: "starter",
			},
		});
		const mockCheckoutSessionEvent = {
			type: "checkout.session.completed",
			data: {
				object: {
					mode: "subscription",
					subscription: testSubscriptionId,
					metadata: {
						referenceId: testReferenceId,
						subscriptionId: testSubscriptionId,
					},
				},
			},
		};

		const mockSubscription = createSubscription({
			id: testSubscriptionId,
			customer: "cus_mock123",
			items: {
				object: "list",
				data: [
					createSubscriptionItem({
						price: createPrice({
							id: TEST_PRICES.starter,
						}),
					}),
				],
				has_more: false,
				url: "/v1/subscription_items",
			},
		});

		const stripeForTest = {
			...stripeOptions.stripeClient,
			subscriptions: {
				...stripeOptions.stripeClient.subscriptions,
				retrieve: vi.fn().mockResolvedValue(mockSubscription),
			},
			webhooks: {
				constructEventAsync: vi
					.fn()
					.mockResolvedValue(mockCheckoutSessionEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth: webhookTestAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const webhookTestCtx = await webhookTestAuth.$context;

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockCheckoutSessionEvent),
			},
		);
		const response = await webhookTestAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		const updatedSubscription =
			await webhookTestCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [
					{
						field: "id",
						value: testSubscriptionId,
					},
				],
			});

		expect(updatedSubscription).toMatchObject({
			id: testSubscriptionId,
			status: "active",
			periodStart: expect.any(Date),
			periodEnd: expect.any(Date),
			plan: "starter",
		});
		expect(updatedSubscription?.periodStart?.getTime()).not.toBeNaN();
		expect(updatedSubscription?.periodEnd?.getTime()).not.toBeNaN();
	});

	test("should handle subscription webhook events with trial", async ({
		memory,
		stripeOptions,
	}) => {
		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(stripeOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		const { id: testReferenceId } = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "test@email.com",
			},
		});
		const { id: testSubscriptionId } = await testCtx.adapter.create({
			model: "subscription",
			data: {
				referenceId: testReferenceId,
				stripeCustomerId: "cus_mock123",
				status: "incomplete",
				plan: "starter",
			},
		});
		const mockCheckoutSessionEvent = {
			type: "checkout.session.completed",
			data: {
				object: {
					mode: "subscription",
					subscription: testSubscriptionId,
					metadata: {
						referenceId: testReferenceId,
						subscriptionId: testSubscriptionId,
					},
				},
			},
		};

		const now = Math.floor(Date.now() / 1000);
		const mockSubscription = createSubscription({
			id: testSubscriptionId,
			customer: "cus_mock123",
			items: {
				object: "list",
				data: [
					createSubscriptionItem({
						price: createPrice({
							id: TEST_PRICES.starter,
						}),
					}),
				],
				has_more: false,
				url: "/v1/subscription_items",
			},
			trial_start: now,
			trial_end: now + 30 * 24 * 60 * 60,
		});

		const stripeForTest = {
			...stripeOptions.stripeClient,
			subscriptions: {
				...stripeOptions.stripeClient.subscriptions,
				retrieve: vi.fn().mockResolvedValue(mockSubscription),
			},
			webhooks: {
				constructEventAsync: vi
					.fn()
					.mockResolvedValue(mockCheckoutSessionEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth: webhookTestAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const webhookTestCtx = await webhookTestAuth.$context;

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockCheckoutSessionEvent),
			},
		);
		const response = await webhookTestAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		const updatedSubscription =
			await webhookTestCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [
					{
						field: "id",
						value: testSubscriptionId,
					},
				],
			});

		expect(updatedSubscription).toMatchObject({
			id: testSubscriptionId,
			status: "active",
			periodStart: expect.any(Date),
			periodEnd: expect.any(Date),
			plan: "starter",
			trialStart: expect.any(Date),
			trialEnd: expect.any(Date),
		});
		expect(updatedSubscription?.periodStart?.getTime()).not.toBeNaN();
		expect(updatedSubscription?.periodEnd?.getTime()).not.toBeNaN();
		expect(updatedSubscription?.trialStart?.getTime()).not.toBeNaN();
		expect(updatedSubscription?.trialEnd?.getTime()).not.toBeNaN();
	});

	test("should handle subscription deletion webhook", async ({
		memory,
		stripeOptions,
	}) => {
		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(stripeOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		const { id: userId } = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "delete-test@email.com",
			},
		});

		const subId = "test_sub_delete";

		await testCtx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userId,
				stripeCustomerId: "cus_delete_test",
				status: "active",
				plan: "starter",
				stripeSubscriptionId: "sub_delete_test",
			},
		});

		const subscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [
				{
					field: "referenceId",
					value: userId,
				},
			],
		});

		const mockDeleteEvent = {
			type: "customer.subscription.deleted",
			data: {
				object: {
					id: "sub_delete_test",
					customer: subscription?.stripeCustomerId,
					status: "canceled",
					metadata: {
						referenceId: subscription?.referenceId,
						subscriptionId: subscription?.id,
					},
				},
			},
		};

		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockDeleteEvent),
			},
			subscriptions: {
				retrieve: vi.fn().mockResolvedValue({
					status: "canceled",
					id: subId,
				}),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth: webhookTestAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const webhookTestCtx = await webhookTestAuth.$context;

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockDeleteEvent),
			},
		);

		const response = await webhookTestAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		if (subscription) {
			const updatedSubscription =
				await webhookTestCtx.adapter.findOne<Subscription>({
					model: "subscription",
					where: [
						{
							field: "id",
							value: subscription.id,
						},
					],
				});
			expect(updatedSubscription?.status).toBe("canceled");
		}
	});

	test("should handle customer.subscription.created webhook event", async ({
		memory,
		stripeOptions,
	}) => {
		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		// Create a user with stripeCustomerId
		const userWithCustomerId = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "dashboard-user@test.com",
				name: "Dashboard User",
				emailVerified: true,
				stripeCustomerId: "cus_dashboard_test",
			},
		});

		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_dashboard_created",
					customer: "cus_dashboard_test",
					status: "active",
					items: {
						data: [
							{
								price: {
									id: TEST_PRICES.starter,
									recurring: {
										interval: "year",
									},
								},
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was created in database
		const subscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [
				{ field: "stripeSubscriptionId", value: "sub_dashboard_created" },
			],
		});

		expect(subscription).toBeDefined();
		expect(subscription?.referenceId).toBe(userWithCustomerId.id);
		expect(subscription?.stripeCustomerId).toBe("cus_dashboard_test");
		expect(subscription?.status).toBe("active");
		expect(subscription?.plan).toBe("starter");
		expect(subscription?.seats).toBe(1);
		expect(subscription?.billingInterval).toBe("year");
	});

	describe("customer.subscription.created with a shared stripeCustomerId", () => {
		async function setup(stripeOptions: StripeOptions) {
			const stripeForTest = {
				...stripeOptions.stripeClient,
				customers: {
					...stripeOptions.stripeClient.customers,
					retrieve: vi.fn(),
				},
				webhooks: {
					constructEventAsync: vi.fn(),
				},
			};
			const { auth } = await getTestInstance(
				{
					plugins: [
						organization(),
						stripe({
							...stripeOptions,
							stripeClient: stripeForTest as unknown as Stripe,
							stripeWebhookSecret: "test_secret",
							organization: {
								enabled: true,
							},
						}),
					],
				},
				{
					disableTestUser: true,
				},
			);
			const ctx = await auth.$context;
			const createUser = (email: string) =>
				ctx.adapter.create<User>({
					model: "user",
					data: {
						email,
						name: email,
						emailVerified: true,
						stripeCustomerId: "cus_shared",
					},
				});
			const deliver = async () => {
				const event = createSubscriptionEvent("customer.subscription.created", {
					id: "sub_shared",
					customer: "cus_shared",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({
									id: TEST_PRICES.starter,
								}),
							}),
						],
						has_more: false,
						url: "",
					},
				});
				stripeForTest.webhooks.constructEventAsync.mockResolvedValue(event);
				const response = await auth.handler(
					new Request("http://localhost:3000/api/auth/stripe/webhook", {
						method: "POST",
						headers: {
							"stripe-signature": "test_signature",
						},
						body: JSON.stringify(event),
					}),
				);
				expect(response.status).toBe(200);
				return ctx.adapter.findOne<Subscription>({
					model: "subscription",
					where: [{ field: "stripeSubscriptionId", value: "sub_shared" }],
				});
			};
			return { ctx, stripeForTest, createUser, deliver };
		}

		test("attributes the subscription to the owner named by the customer metadata", async ({
			stripeOptions,
		}) => {
			const { stripeForTest, createUser, deliver } = await setup(stripeOptions);
			await createUser("first@test.com");
			const owner = await createUser("owner@test.com");
			stripeForTest.customers.retrieve.mockResolvedValue({
				id: "cus_shared",
				deleted: false,
				metadata: {
					customerType: "user",
					userId: owner.id,
				},
			});

			const subscription = await deliver();

			expect(subscription?.referenceId).toBe(owner.id);
		});

		test("attributes the subscription to the user when an organization shares the customer id", async ({
			stripeOptions,
		}) => {
			const { ctx, stripeForTest, createUser, deliver } =
				await setup(stripeOptions);
			await ctx.adapter.create({
				model: "organization",
				data: {
					name: "Shared",
					slug: "shared",
					createdAt: new Date(),
					stripeCustomerId: "cus_shared",
				},
			});
			const owner = await createUser("owner@test.com");
			stripeForTest.customers.retrieve.mockResolvedValue({
				id: "cus_shared",
				deleted: false,
				metadata: {
					customerType: "user",
					userId: owner.id,
				},
			});

			const subscription = await deliver();

			expect(subscription?.referenceId).toBe(owner.id);
		});

		test("does not attribute the subscription when the customer names no owner", async ({
			stripeOptions,
		}) => {
			const { stripeForTest, createUser, deliver } = await setup(stripeOptions);
			await createUser("first@test.com");
			await createUser("second@test.com");
			stripeForTest.customers.retrieve.mockResolvedValue({
				id: "cus_shared",
				deleted: false,
				metadata: {},
			});

			const subscription = await deliver();

			expect(subscription).toBeNull();
		});

		test("does not attribute a shared customer id when the Stripe customer was deleted", async ({
			stripeOptions,
		}) => {
			const { stripeForTest, createUser, deliver } = await setup(stripeOptions);
			await createUser("first@test.com");
			await createUser("second@test.com");
			stripeForTest.customers.retrieve.mockResolvedValue({
				id: "cus_shared",
				deleted: true,
			});

			const subscription = await deliver();

			expect(subscription).toBeNull();
		});

		test("control: attributes a single stored customer id without calling Stripe", async ({
			stripeOptions,
		}) => {
			const { stripeForTest, createUser, deliver } = await setup(stripeOptions);
			const owner = await createUser("owner@test.com");
			stripeForTest.customers.retrieve.mockRejectedValue(
				new Error("Stripe is unavailable"),
			);

			const subscription = await deliver();

			expect(stripeForTest.customers.retrieve).not.toHaveBeenCalled();
			expect(subscription?.referenceId).toBe(owner.id);
		});
	});

	test("should store billingInterval as year for annual subscriptions", async ({
		memory,
		stripeOptions,
	}) => {
		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		// Create a user with stripeCustomerId
		const userWithCustomerId = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "annual-user@test.com",
				name: "Annual User",
				emailVerified: true,
				stripeCustomerId: "cus_annual_test",
			},
		});

		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_annual_created",
					customer: "cus_annual_test",
					status: "active",
					items: {
						data: [
							{
								price: {
									id: TEST_PRICES.starter,
									recurring: { interval: "year" },
								},
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was created with annual billing interval
		const subscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_annual_created" }],
		});

		expect(subscription).toBeDefined();
		expect(subscription?.referenceId).toBe(userWithCustomerId.id);
		expect(subscription?.billingInterval).toBe("year");
	});
	test("should not create duplicate subscription if already exists", async ({
		memory,
		stripeOptions,
	}) => {
		const onSubscriptionCreatedCallback = vi.fn();

		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...stripeOptions.subscription,
				onSubscriptionCreated: onSubscriptionCreatedCallback,
			},
		} as StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		// Create user
		const user = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "duplicate-sub@test.com",
				name: "Duplicate Test",
				emailVerified: true,
				stripeCustomerId: "cus_duplicate_test",
			},
		});

		// Create existing subscription
		await testCtx.adapter.create({
			model: "subscription",
			data: {
				referenceId: user.id,
				stripeCustomerId: "cus_duplicate_test",
				stripeSubscriptionId: "sub_already_exists",
				status: "active",
				plan: "starter",
			},
		});

		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_already_exists",
					customer: "cus_duplicate_test",
					status: "active",
					items: {
						data: [
							{
								price: { id: TEST_PRICES.starter },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify only one subscription exists (no duplicate)
		const subscriptions = await testCtx.adapter.findMany<Subscription>({
			model: "subscription",
			where: [
				{
					field: "stripeSubscriptionId",
					value: "sub_already_exists",
				},
			],
		});

		expect(subscriptions.length).toBe(1);

		// Verify callback was NOT called (early return due to existing subscription)
		expect(onSubscriptionCreatedCallback).not.toHaveBeenCalled();
	});

	test("should skip subscription creation when user not found", async ({
		memory,
		stripeOptions,
	}) => {
		const onSubscriptionCreatedCallback = vi.fn();

		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...stripeOptions.subscription,
				onSubscriptionCreated: onSubscriptionCreatedCallback,
			},
		} as StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_no_user",
					customer: "cus_nonexistent",
					status: "active",
					items: {
						data: [
							{
								price: { id: TEST_PRICES.starter },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was NOT created
		const subscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_no_user" }],
		});

		expect(subscription).toBeNull();

		// Verify callback was NOT called (early return due to user not found)
		expect(onSubscriptionCreatedCallback).not.toHaveBeenCalled();
	});

	test("should skip subscription creation when plan not found", async ({
		memory,
		stripeOptions,
	}) => {
		const onSubscriptionCreatedCallback = vi.fn();

		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...stripeOptions.subscription,
				onSubscriptionCreated: onSubscriptionCreatedCallback,
			},
		} as StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		// Create user
		await testCtx.adapter.create({
			model: "user",
			data: {
				email: "no-plan@test.com",
				name: "No Plan User",
				emailVerified: true,
				stripeCustomerId: "cus_no_plan",
			},
		});

		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_no_plan",
					customer: "cus_no_plan",
					status: "active",
					items: {
						data: [
							{
								price: { id: "price_unknown" }, // Unknown price
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was NOT created (no matching plan)
		const subscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_no_plan" }],
		});

		expect(subscription).toBeNull();

		// Verify callback was NOT called (early return due to plan not found)
		expect(onSubscriptionCreatedCallback).not.toHaveBeenCalled();
	});

	test("should skip creating subscription when metadata.subscriptionId exists", async ({
		memory,
		stripeOptions,
	}) => {
		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const {
			auth: testAuth,
			client,
			sessionSetter,
		} = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [stripeClient({ subscription: true })],
				},
			},
		);
		const testCtx = await testAuth.$context;

		// Create user and sign in
		const userRes = await client.signUp.email(
			{
				...testUser,
			},
			{ throw: true },
		);
		const userId = userRes.user.id;

		const headers = new Headers();
		await client.signIn.email(
			{
				...testUser,
			},
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// User upgrades to paid plan - this creates an "incomplete" subscription
		await client.subscription.upgrade({
			plan: "starter",
			fetchOptions: { headers },
		});

		// Verify the incomplete subscription was created
		const incompleteSubscription = await testCtx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "referenceId", value: userId }],
		});
		assert(
			incompleteSubscription,
			"Expected incomplete subscription to be created",
		);
		expect(incompleteSubscription.status).toBe("incomplete");
		expect(incompleteSubscription.stripeSubscriptionId).toBeUndefined();

		// Get user with stripeCustomerId
		const user = await testCtx.adapter.findOne<
			User & { stripeCustomerId?: string }
		>({
			model: "user",
			where: [{ field: "id", value: userId }],
		});
		const stripeCustomerId = user?.stripeCustomerId;
		expect(stripeCustomerId).toBeDefined();

		// Simulate `customer.subscription.created` webhook arriving
		const mockEvent = {
			type: "customer.subscription.created",
			data: {
				object: {
					id: "sub_new_from_checkout",
					customer: stripeCustomerId,
					status: "active",
					metadata: {
						subscriptionId: incompleteSubscription.id,
					},
					items: {
						data: [
							{
								price: { id: TEST_PRICES.starter },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
					cancel_at_period_end: false,
				},
			},
		};

		stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockEvent),
			},
		);

		const response = await testAuth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify that no duplicate subscription was created
		const allSubscriptions = await testCtx.adapter.findMany<Subscription>({
			model: "subscription",
			where: [{ field: "referenceId", value: userId }],
		});
		expect(allSubscriptions.length).toBe(1);
	});

	test("should execute subscription event handlers", async ({
		memory,
		stripeOptions,
	}) => {
		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(stripeOptions)],
			},
			{
				disableTestUser: true,
			},
		);
		const testCtx = await testAuth.$context;

		const { id: userId } = await testCtx.adapter.create({
			model: "user",
			data: {
				email: "event-handler-test@email.com",
			},
		});

		const onSubscriptionComplete = vi.fn();
		const onSubscriptionUpdate = vi.fn();
		const onSubscriptionCancel = vi.fn();
		const onSubscriptionDeleted = vi.fn();

		const testOptions = {
			...stripeOptions,
			subscription: {
				...stripeOptions.subscription,
				onSubscriptionComplete,
				onSubscriptionUpdate,
				onSubscriptionCancel,
				onSubscriptionDeleted,
			},
			stripeWebhookSecret: "test_secret",
		} satisfies StripeOptions;

		// Test subscription complete handler
		const mockSubscription = createSubscription({
			id: "sub_123",
			customer: "cus_123",
			items: {
				object: "list",
				data: [
					createSubscriptionItem({
						price: createPrice({
							id: TEST_PRICES.starter,
						}),
					}),
				],
				has_more: false,
				url: "/v1/subscription_items",
			},
		});

		const mockStripeForEvents = {
			...testOptions.stripeClient,
			subscriptions: {
				retrieve: vi.fn().mockResolvedValue(mockSubscription),
			},
			webhooks: {
				constructEventAsync: vi.fn(),
			},
		};

		const eventTestOptions = {
			...testOptions,
			stripeClient: mockStripeForEvents as unknown as Stripe,
		};

		const { auth: eventTestAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(eventTestOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const eventTestCtx = await eventTestAuth.$context;

		const { id: testSubscriptionId } = await eventTestCtx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userId,
				stripeCustomerId: "cus_123",
				stripeSubscriptionId: "sub_123",
				status: "incomplete",
				plan: "starter",
			},
		});

		const completeEvent = {
			type: "checkout.session.completed",
			data: {
				object: {
					id: "cs_event_123",
					mode: "subscription",
					payment_status: "paid",
					customer: "cus_123",
					subscription: "sub_123",
					metadata: {
						referenceId: userId,
						subscriptionId: testSubscriptionId,
					},
				},
			},
		};
		mockStripeForEvents.webhooks.constructEventAsync.mockResolvedValue(
			completeEvent,
		);

		const webhookRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(completeEvent),
			},
		);

		await eventTestAuth.handler(webhookRequest);

		expect(onSubscriptionComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				event: expect.any(Object),
				subscription: expect.any(Object),
				stripeSubscription: expect.any(Object),
				plan: expect.any(Object),
			}),
			expect.objectContaining({
				context: expect.any(Object),
				_flag: expect.any(String),
			}),
		);

		const updateEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_123",
				customer: "cus_123",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
							}),
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);

		const updateRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(updateEvent),
			},
		);

		mockStripeForEvents.webhooks.constructEventAsync.mockReturnValue(
			updateEvent,
		);
		mockStripeForEvents.subscriptions.retrieve.mockResolvedValue(
			updateEvent.data.object,
		);
		await eventTestAuth.handler(updateRequest);
		expect(onSubscriptionUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				event: expect.any(Object),
				subscription: expect.any(Object),
			}),
		);

		const userCancelEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_123",
				customer: "cus_123",
				cancel_at_period_end: true,
				cancellation_details: {
					reason: "cancellation_requested",
					comment: "Customer canceled subscription",
					feedback: null,
					feedback_option: null,
				},
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
							}),
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);

		const userCancelRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(userCancelEvent),
			},
		);

		mockStripeForEvents.webhooks.constructEventAsync.mockReturnValue(
			userCancelEvent,
		);
		mockStripeForEvents.subscriptions.retrieve.mockResolvedValue(
			userCancelEvent.data.object,
		);
		await eventTestAuth.handler(userCancelRequest);
		const cancelEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_123",
				customer: "cus_123",
				cancel_at_period_end: true,
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
							}),
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);

		const cancelRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(cancelEvent),
			},
		);

		mockStripeForEvents.webhooks.constructEventAsync.mockReturnValue(
			cancelEvent,
		);
		mockStripeForEvents.subscriptions.retrieve.mockResolvedValue(
			cancelEvent.data.object,
		);
		await eventTestAuth.handler(cancelRequest);

		expect(onSubscriptionCancel).toHaveBeenCalled();

		const deleteEvent = {
			type: "customer.subscription.deleted",
			data: {
				object: {
					id: "sub_123",
					customer: "cus_123",
					status: "canceled",
					metadata: {
						referenceId: userId,
						subscriptionId: testSubscriptionId,
					},
				},
			},
		};

		const deleteRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(deleteEvent),
			},
		);

		mockStripeForEvents.webhooks.constructEventAsync.mockReturnValue(
			deleteEvent,
		);
		await eventTestAuth.handler(deleteRequest);

		expect(onSubscriptionDeleted).toHaveBeenCalled();
	});

	test("should return updated subscription in onSubscriptionUpdate callback", async ({
		memory,
		stripeOptions,
	}) => {
		const onSubscriptionUpdate = vi.fn();

		// Simulate subscription update event (e.g., seat change from 1 to 5)
		const updateEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_update_test",
				customer: "cus_update_test",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
							}),
							quantity: 5, // Updated from 1 to 5
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);
		const stripeForTest = {
			...stripeOptions.stripeClient,
			subscriptions: {
				...stripeOptions.stripeClient.subscriptions,
				retrieve: vi.fn().mockResolvedValue(updateEvent.data.object),
			},
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(updateEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...stripeOptions.subscription,
				onSubscriptionUpdate,
			},
		} satisfies StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const ctx = await testAuth.$context;

		const { id: testReferenceId } = await ctx.adapter.create({
			model: "user",
			data: {
				email: "update-callback@email.com",
			},
		});

		const { id: testSubscriptionId } = await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: testReferenceId,
				stripeCustomerId: "cus_update_test",
				stripeSubscriptionId: "sub_update_test",
				status: "active",
				plan: "starter",
				seats: 1,
			},
		});

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(updateEvent),
			},
		);

		await testAuth.handler(mockRequest);

		// Verify that onSubscriptionUpdate was called
		expect(onSubscriptionUpdate).toHaveBeenCalledTimes(1);

		// Verify that the callback received the UPDATED subscription (seats: 5, not 1)
		const callbackArg = onSubscriptionUpdate.mock.calls[0]?.[0];
		expect(callbackArg).toBeDefined();
		expect(callbackArg.subscription).toMatchObject({
			id: testSubscriptionId,
			seats: 5, // Should be the NEW value, not the old value (1)
			status: "active",
			plan: "starter",
		});

		// Also verify the subscription was actually updated in the database
		const updatedSub = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "id", value: testSubscriptionId }],
		});
		expect(updatedSub?.seats).toBe(5);
	});

	test("should sync stripeScheduleId from webhook when schedule is present", async ({
		memory,
		stripeOptions,
	}) => {
		const updateEvent = {
			type: "customer.subscription.updated",
			data: {
				object: {
					id: "sub_schedule_sync",
					customer: "cus_schedule_sync",
					status: "active",
					schedule: "sub_schedule_from_stripe",
					items: {
						data: [
							{
								price: { id: TEST_PRICES.starter },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
				},
			},
		};

		const stripeForTest = {
			...stripeOptions.stripeClient,
			subscriptions: {
				...stripeOptions.stripeClient.subscriptions,
				retrieve: vi.fn().mockResolvedValue(updateEvent.data.object),
			},
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(updateEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		} satisfies StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const ctx = await testAuth.$context;

		const { id: userId } = await ctx.adapter.create({
			model: "user",
			data: { email: "schedule-sync@email.com" },
		});

		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userId,
				stripeCustomerId: "cus_schedule_sync",
				stripeSubscriptionId: "sub_schedule_sync",
				status: "active",
				plan: "starter",
			},
		});

		await testAuth.handler(
			new Request("http://localhost:3000/api/auth/stripe/webhook", {
				method: "POST",
				headers: { "stripe-signature": "test_signature" },
				body: JSON.stringify(updateEvent),
			}),
		);

		const sub = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_schedule_sync" }],
		});
		expect(sub?.stripeScheduleId).toBe("sub_schedule_from_stripe");
	});

	test("should clear stripeScheduleId from webhook when schedule is removed", async ({
		memory,
		stripeOptions,
	}) => {
		const updateEvent = {
			type: "customer.subscription.updated",
			data: {
				object: {
					id: "sub_schedule_clear",
					customer: "cus_schedule_clear",
					status: "active",
					schedule: null,
					items: {
						data: [
							{
								price: { id: TEST_PRICES.starter },
								quantity: 1,
								current_period_start: Math.floor(Date.now() / 1000),
								current_period_end:
									Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
							},
						],
					},
				},
			},
		};

		const stripeForTest = {
			...stripeOptions.stripeClient,
			subscriptions: {
				...stripeOptions.stripeClient.subscriptions,
				retrieve: vi.fn().mockResolvedValue(updateEvent.data.object),
			},
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(updateEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		} satisfies StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const ctx = await testAuth.$context;

		const { id: userId } = await ctx.adapter.create({
			model: "user",
			data: { email: "schedule-clear@email.com" },
		});

		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userId,
				stripeCustomerId: "cus_schedule_clear",
				stripeSubscriptionId: "sub_schedule_clear",
				status: "active",
				plan: "starter",
				stripeScheduleId: "sub_schedule_old",
			},
		});

		await testAuth.handler(
			new Request("http://localhost:3000/api/auth/stripe/webhook", {
				method: "POST",
				headers: { "stripe-signature": "test_signature" },
				body: JSON.stringify(updateEvent),
			}),
		);

		const sub = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_schedule_clear" }],
		});
		expect(sub?.stripeScheduleId).toBeNull();
	});

	test("should clear stripeScheduleId on subscription deleted webhook", async ({
		memory,
		stripeOptions,
	}) => {
		const deleteEvent = {
			type: "customer.subscription.deleted",
			data: {
				object: {
					id: "sub_delete_schedule",
					customer: "cus_delete_schedule",
					status: "canceled",
					metadata: {},
				},
			},
		};

		const stripeForTest = {
			...stripeOptions.stripeClient,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(deleteEvent),
			},
		};

		const testOptions = {
			...stripeOptions,
			stripeClient: stripeForTest as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		} satisfies StripeOptions;

		const { auth: testAuth } = await getTestInstance(
			{
				database: memory,
				plugins: [stripe(testOptions)],
			},
			{
				disableTestUser: true,
			},
		);

		const ctx = await testAuth.$context;

		const { id: userId } = await ctx.adapter.create({
			model: "user",
			data: { email: "delete-schedule@email.com" },
		});

		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userId,
				stripeCustomerId: "cus_delete_schedule",
				stripeSubscriptionId: "sub_delete_schedule",
				status: "active",
				plan: "starter",
				stripeScheduleId: "sub_schedule_will_be_cleared",
			},
		});

		await testAuth.handler(
			new Request("http://localhost:3000/api/auth/stripe/webhook", {
				method: "POST",
				headers: { "stripe-signature": "test_signature" },
				body: JSON.stringify(deleteEvent),
			}),
		);

		const sub = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_delete_schedule" }],
		});
		expect(sub?.stripeScheduleId).toBeNull();
		expect(sub?.status).toBe("canceled");
	});

	describe("Webhook Error Handling (Stripe v19)", () => {
		test("should handle invalid webhook signature with constructEventAsync", async ({
			memory,
			stripeOptions,
		}) => {
			const mockError = new Error("Invalid signature");
			const stripeWithError = {
				...stripeOptions.stripeClient,
				webhooks: {
					constructEventAsync: vi.fn().mockRejectedValue(mockError),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeWithError as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{
					disableTestUser: true,
				},
			);

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "invalid_signature",
					},
					body: JSON.stringify({ type: "test.event" }),
				},
			);

			const response = await testAuth.handler(mockRequest);
			expect(response.status).toBe(400);
			const data = await response.json();
			expect(data.message).toContain("Failed to construct Stripe event");
		});

		test("should reject webhook request without stripe-signature header", async ({
			memory,
			stripeOptions,
		}) => {
			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(stripeOptions)],
				},
				{
					disableTestUser: true,
				},
			);

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
					},
					body: JSON.stringify({ type: "test.event" }),
				},
			);

			const response = await testAuth.handler(mockRequest);
			expect(response.status).toBe(400);
			const data = await response.json();
			expect(data.message).toContain("Stripe signature not found");
		});

		test("should handle constructEventAsync returning null/undefined", async ({
			memory,
			stripeOptions,
		}) => {
			const stripeWithNull = {
				...stripeOptions.stripeClient,
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(null),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeWithNull as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{
					disableTestUser: true,
				},
			);

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "test_signature",
					},
					body: JSON.stringify({ type: "test.event" }),
				},
			);

			const response = await testAuth.handler(mockRequest);
			expect(response.status).toBe(400);
			const data = await response.json();
			expect(data.message).toContain("Failed to construct Stripe event");
		});

		test("should handle async errors in webhook event processing", async ({
			memory,
			stripeOptions,
		}) => {
			const errorThrowingHandler = vi
				.fn()
				.mockRejectedValue(new Error("Event processing failed"));

			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					retrieve: vi.fn().mockRejectedValue(new Error("Stripe API error")),
				},
				webhooks: {
					constructEventAsync: vi.fn(),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
				subscription: {
					...stripeOptions.subscription,
					onSubscriptionComplete: errorThrowingHandler,
				},
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions as StripeOptions)],
				},
				{
					disableTestUser: true,
				},
			);
			const testCtx = await testAuth.$context;

			const { id: createdSubscriptionId } = await testCtx.adapter.create({
				model: "subscription",
				data: {
					referenceId: "user_123",
					stripeCustomerId: "cus_123",
					status: "incomplete",
					plan: "starter",
				},
			});

			const mockEvent = {
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_async_error",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_123",
						subscription: "sub_123",
						metadata: {
							referenceId: "user_123",
							subscriptionId: createdSubscriptionId,
						},
					},
				},
			};
			stripeForTest.webhooks.constructEventAsync.mockResolvedValue(mockEvent);

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "test_signature",
					},
					body: JSON.stringify(mockEvent),
				},
			);

			const response = await testAuth.handler(mockRequest);
			// Errors inside event handlers are caught and logged but don't fail the webhook
			// This prevents Stripe from retrying and is the expected behavior
			expect(response.status).toBe(200);
			const data = await response.json();
			expect(data).toEqual({ success: true });
			// Verify the error was logged (via the stripeClient.subscriptions.retrieve rejection)
			expect(stripeForTest.subscriptions.retrieve).toHaveBeenCalled();
		});

		test("should successfully process webhook with valid async signature verification", async ({
			memory,
			stripeOptions,
		}) => {
			const mockEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_test_async",
					customer: "cus_test_async",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({
									id: TEST_PRICES.starter,
								}),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);

			const stripeForTest = {
				...stripeOptions.stripeClient,
				webhooks: {
					// Simulate async verification success
					constructEventAsync: vi.fn().mockResolvedValue(mockEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret_async",
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{
					disableTestUser: true,
				},
			);
			const testCtx = await testAuth.$context;

			const { id: testUserId } = await testCtx.adapter.create({
				model: "user",
				data: {
					email: "async-test@email.com",
				},
			});

			await testCtx.adapter.create({
				model: "subscription",
				data: {
					referenceId: testUserId,
					stripeCustomerId: "cus_test_async",
					stripeSubscriptionId: "sub_test_async",
					status: "incomplete",
					plan: "starter",
				},
			});

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "valid_async_signature",
					},
					body: JSON.stringify(mockEvent),
				},
			);

			const response = await testAuth.handler(mockRequest);
			expect(response.status).toBe(200);
			expect(stripeForTest.webhooks.constructEventAsync).toHaveBeenCalledWith(
				expect.any(String),
				"valid_async_signature",
				"test_secret_async",
			);

			const data = await response.json();
			expect(data).toEqual({ success: true });
		});

		test("should warn and skip a subscription update without a local subscription", async ({
			memory,
			stripeOptions,
		}) => {
			const mockEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_test_unknown",
					customer: "cus_test_unknown",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({
									id: TEST_PRICES.starter,
								}),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			const onSubscriptionUpdate = vi.fn();
			const log = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					logger: {
						log,
					},
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								webhooks: {
									constructEventAsync: vi.fn().mockResolvedValue(mockEvent),
								},
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{
					disableTestUser: true,
				},
			);

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: {
						"stripe-signature": "test_signature",
					},
					body: JSON.stringify(mockEvent),
				}),
			);

			expect(response.status).toBe(200);
			expect(onSubscriptionUpdate).not.toHaveBeenCalled();
			expect(log).toHaveBeenCalledWith(
				"warn",
				"Stripe webhook warning: Subscription not found for subscriptionId: sub_test_unknown",
			);
			expect(log).not.toHaveBeenCalledWith("error", expect.anything());
		});

		test("should call constructEventAsync with exactly 3 required parameters", async ({
			memory,
			stripeOptions,
		}) => {
			const mockEvent = {
				type: "customer.subscription.created",
				data: {
					object: {
						id: "sub_test_params",
						customer: "cus_test_params",
						status: "active",
					},
				},
			};

			const stripeForTest = {
				...stripeOptions.stripeClient,
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(mockEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret_params",
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{
					disableTestUser: true,
				},
			);

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "test_signature_params",
					},
					body: JSON.stringify(mockEvent),
				},
			);

			await testAuth.handler(mockRequest);

			// Verify that constructEventAsync is called with exactly 3 required parameters
			// (payload, signature, secret) and no optional parameters
			expect(stripeForTest.webhooks.constructEventAsync).toHaveBeenCalledWith(
				expect.any(String), // payload
				"test_signature_params", // signature
				"test_secret_params", // secret
			);

			// Verify it was called exactly once
			expect(stripeForTest.webhooks.constructEventAsync).toHaveBeenCalledTimes(
				1,
			);
		});

		test("should support Stripe v18 with sync constructEvent method", async ({
			memory,
			stripeOptions,
		}) => {
			const mockEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_test_v18",
					customer: "cus_test_v18",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({
									id: TEST_PRICES.starter,
								}),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);

			// Simulate Stripe v18 - only has sync constructEvent, no constructEventAsync
			const stripeV18 = {
				...stripeOptions.stripeClient,
				webhooks: {
					constructEvent: vi.fn().mockReturnValue(mockEvent),
					// v18 doesn't have constructEventAsync
					constructEventAsync: undefined,
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeV18 as unknown as Stripe,
				stripeWebhookSecret: "test_secret_v18",
			};

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{
					disableTestUser: true,
				},
			);
			const testCtx = await testAuth.$context;

			const { id: testUserId } = await testCtx.adapter.create({
				model: "user",
				data: {
					email: "v18-test@email.com",
				},
			});

			await testCtx.adapter.create({
				model: "subscription",
				data: {
					referenceId: testUserId,
					stripeCustomerId: "cus_test_v18",
					stripeSubscriptionId: "sub_test_v18",
					status: "incomplete",
					plan: "starter",
				},
			});

			const mockRequest = new Request(
				"http://localhost:3000/api/auth/stripe/webhook",
				{
					method: "POST",
					headers: {
						"stripe-signature": "test_signature_v18",
					},
					body: JSON.stringify(mockEvent),
				},
			);

			const response = await testAuth.handler(mockRequest);
			expect(response.status).toBe(200);

			// Verify that constructEvent (sync) was called instead of constructEventAsync
			expect(stripeV18.webhooks.constructEvent).toHaveBeenCalledWith(
				expect.any(String),
				"test_signature_v18",
				"test_secret_v18",
			);
			expect(stripeV18.webhooks.constructEvent).toHaveBeenCalledTimes(1);

			const data = await response.json();
			expect(data).toEqual({ success: true });
		});
	});
	describe("webhook: cancel_at_period_end cancellation", () => {
		test("should sync cancelAtPeriodEnd and canceledAt when user cancels via Billing Portal (at_period_end mode)", async ({
			memory,
			stripeOptions,
		}) => {
			const { auth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(stripeOptions)],
				},
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;

			// Setup: Create user and active subscription
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "cancel-period-end@test.com" },
			});

			const now = Math.floor(Date.now() / 1000);
			const periodEnd = now + 30 * 24 * 60 * 60;
			const canceledAt = now;

			const { id: subscriptionId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_cancel_test",
					stripeSubscriptionId: "sub_cancel_period_end",
					status: "active",
					plan: "starter",
					cancelAtPeriodEnd: false,
					cancelAt: null,
					canceledAt: null,
				},
			});

			// Simulate: Stripe webhook for cancel_at_period_end
			const webhookEvent = {
				type: "customer.subscription.updated",
				data: {
					object: {
						id: "sub_cancel_period_end",
						customer: "cus_cancel_test",
						status: "active",
						cancel_at_period_end: true,
						cancel_at: null,
						canceled_at: canceledAt,
						ended_at: null,
						items: {
							data: [
								{
									price: { id: "price_starter_123", lookup_key: null },
									quantity: 1,
									current_period_start: now,
									current_period_end: periodEnd,
								},
							],
						},
						cancellation_details: {
							reason: "cancellation_requested",
							comment: "User requested cancellation",
						},
					},
				},
			};

			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(webhookEvent.data.object),
				},
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(webhookEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: webhookAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const response = await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(webhookEvent),
				}),
			);

			expect(response.status).toBe(200);

			const updatedSub = await webhookCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: subscriptionId }],
			});

			expect(updatedSub).toMatchObject({
				status: "active",
				cancelAtPeriodEnd: true,
				cancelAt: null,
				canceledAt: expect.any(Date),
				endedAt: null,
			});
		});

		test("should sync cancelAt when subscription is scheduled to cancel at a specific date", async ({
			memory,
			stripeOptions,
		}) => {
			const { auth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(stripeOptions)],
				},
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;

			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "cancel-at-date@test.com" },
			});

			const now = Math.floor(Date.now() / 1000);
			const cancelAt = now + 15 * 24 * 60 * 60; // Cancel in 15 days
			const canceledAt = now;

			const { id: subscriptionId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_cancel_at_test",
					stripeSubscriptionId: "sub_cancel_at_date",
					status: "active",
					plan: "starter",
					cancelAtPeriodEnd: false,
					cancelAt: null,
					canceledAt: null,
				},
			});

			// Simulate: Dashboard/API cancel with specific date (cancel_at)
			const webhookEvent = {
				type: "customer.subscription.updated",
				data: {
					object: {
						id: "sub_cancel_at_date",
						customer: "cus_cancel_at_test",
						status: "active",
						cancel_at_period_end: false,
						cancel_at: cancelAt,
						canceled_at: canceledAt,
						ended_at: null,
						items: {
							data: [
								{
									price: { id: "price_starter_123", lookup_key: null },
									quantity: 1,
									current_period_start: now,
									current_period_end: now + 30 * 24 * 60 * 60,
								},
							],
						},
					},
				},
			};

			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(webhookEvent.data.object),
				},
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(webhookEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: webhookAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const response = await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(webhookEvent),
				}),
			);

			expect(response.status).toBe(200);

			const updatedSub = await webhookCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: subscriptionId }],
			});

			expect(updatedSub).toMatchObject({
				status: "active",
				cancelAtPeriodEnd: false,
				cancelAt: expect.any(Date),
				canceledAt: expect.any(Date),
				endedAt: null,
			});

			// Verify the cancelAt date is correct
			expect(updatedSub!.cancelAt!.getTime()).toBe(cancelAt * 1000);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/9321
		 */
		test("should pass stripeSubscription to onSubscriptionUpdate", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();

			const now = Math.floor(Date.now() / 1000);
			const cancelAt = now + 15 * 24 * 60 * 60;

			const webhookEvent = {
				type: "customer.subscription.updated",
				data: {
					object: {
						id: "sub_9321",
						customer: "cus_9321",
						status: "active",
						cancel_at_period_end: true,
						cancel_at: cancelAt,
						canceled_at: now,
						ended_at: null,
						items: {
							data: [
								{
									price: { id: "price_starter_123", lookup_key: null },
									quantity: 1,
									current_period_start: now,
									current_period_end: now + 30 * 24 * 60 * 60,
								},
							],
						},
					},
				},
			};

			const constructEventAsync = vi.fn().mockResolvedValue(webhookEvent);
			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(webhookEvent.data.object),
				},
				webhooks: { constructEventAsync },
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
				subscription: {
					...stripeOptions.subscription,
					onSubscriptionUpdate,
				},
			} satisfies StripeOptions;

			const { auth: webhookAuth } = await getTestInstance(
				{ database: memory, plugins: [stripe(testOptions)] },
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const { id: userId } = await webhookCtx.adapter.create({
				model: "user",
				data: { email: "9321@test.com" },
			});
			await webhookCtx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_9321",
					stripeSubscriptionId: "sub_9321",
					status: "active",
					plan: "starter",
				},
			});

			await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(webhookEvent),
				}),
			);

			expect(onSubscriptionUpdate).toHaveBeenCalledWith(
				expect.objectContaining({
					stripeSubscription: expect.any(Object),
				}),
			);
		});

		test("should pass the post-update subscription row to onSubscriptionCancel (symmetry with onSubscriptionUpdate)", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionCancel = vi.fn();

			const now = Math.floor(Date.now() / 1000);
			const periodEnd = now + 30 * 24 * 60 * 60;
			const cancelAt = now + 15 * 24 * 60 * 60;

			const cancelEvent = {
				type: "customer.subscription.updated",
				data: {
					object: {
						id: "sub_cancel_timing",
						customer: "cus_cancel_timing",
						status: "active",
						cancel_at_period_end: true,
						cancel_at: cancelAt,
						canceled_at: now,
						ended_at: null,
						items: {
							data: [
								{
									price: { id: "price_starter_123", lookup_key: null },
									quantity: 1,
									current_period_start: now,
									current_period_end: periodEnd,
								},
							],
						},
						cancellation_details: {
							reason: "cancellation_requested",
							feedback: null,
							comment: null,
						},
					},
				},
			};

			const constructEventAsync = vi.fn().mockResolvedValue(cancelEvent);
			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(cancelEvent.data.object),
				},
				webhooks: { constructEventAsync },
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
				subscription: {
					...stripeOptions.subscription,
					onSubscriptionCancel,
				},
			} satisfies StripeOptions;

			const { auth: webhookAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const { id: userId } = await webhookCtx.adapter.create({
				model: "user",
				data: { email: "cancel-timing@test.com" },
			});

			await webhookCtx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_cancel_timing",
					stripeSubscriptionId: "sub_cancel_timing",
					status: "active",
					plan: "starter",
					cancelAtPeriodEnd: false,
					cancelAt: null,
					canceledAt: null,
				},
			});

			await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(cancelEvent),
				}),
			);

			expect(onSubscriptionCancel).toHaveBeenCalledTimes(1);
			const arg = onSubscriptionCancel.mock.calls[0]?.[0];
			expect(arg.subscription).toMatchObject({
				cancelAtPeriodEnd: true,
				cancelAt: expect.any(Date),
				canceledAt: expect.any(Date),
			});
		});
	});
	describe("webhook: immediate cancellation (subscription deleted)", () => {
		test("should set status=canceled and endedAt when subscription is immediately canceled", async ({
			memory,
			stripeOptions,
		}) => {
			const { auth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(stripeOptions)],
				},
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;

			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "immediate-cancel@test.com" },
			});

			const now = Math.floor(Date.now() / 1000);

			const { id: subscriptionId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_immediate_cancel",
					stripeSubscriptionId: "sub_immediate_cancel",
					status: "active",
					plan: "starter",
				},
			});

			// Simulate: Immediate cancellation via Billing Portal (mode: immediately) or API
			const webhookEvent = {
				type: "customer.subscription.deleted",
				data: {
					object: {
						id: "sub_immediate_cancel",
						customer: "cus_immediate_cancel",
						status: "canceled",
						cancel_at_period_end: false,
						cancel_at: null,
						canceled_at: now,
						ended_at: now,
					},
				},
			};

			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(webhookEvent.data.object),
				},
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(webhookEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: webhookAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const response = await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(webhookEvent),
				}),
			);

			expect(response.status).toBe(200);

			const updatedSub = await webhookCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: subscriptionId }],
			});

			expect(updatedSub).not.toBeNull();
			expect(updatedSub!.status).toBe("canceled");
			expect(updatedSub!.endedAt).not.toBeNull();
		});

		test("should set endedAt when cancel_at_period_end subscription reaches period end", async ({
			memory,
			stripeOptions,
		}) => {
			const { auth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(stripeOptions)],
				},
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;

			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "period-end-reached@test.com" },
			});

			const now = Math.floor(Date.now() / 1000);
			const canceledAt = now - 30 * 24 * 60 * 60; // Canceled 30 days ago

			const { id: subscriptionId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_period_end_reached",
					stripeSubscriptionId: "sub_period_end_reached",
					status: "active",
					plan: "starter",
					cancelAtPeriodEnd: true,
					canceledAt: new Date(canceledAt * 1000),
				},
			});

			// Simulate: Period ended, subscription is now deleted
			const webhookEvent = {
				type: "customer.subscription.deleted",
				data: {
					object: {
						id: "sub_period_end_reached",
						customer: "cus_period_end_reached",
						status: "canceled",
						cancel_at_period_end: true,
						cancel_at: null,
						canceled_at: canceledAt,
						ended_at: now,
					},
				},
			};

			const stripeForTest = {
				...stripeOptions.stripeClient,
				subscriptions: {
					...stripeOptions.stripeClient.subscriptions,
					retrieve: vi.fn().mockResolvedValue(webhookEvent.data.object),
				},
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(webhookEvent),
				},
			};

			const testOptions = {
				...stripeOptions,
				stripeClient: stripeForTest as unknown as Stripe,
				stripeWebhookSecret: "test_secret",
			};

			const { auth: webhookAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [stripe(testOptions)],
				},
				{ disableTestUser: true },
			);
			const webhookCtx = await webhookAuth.$context;

			const response = await webhookAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(webhookEvent),
				}),
			);

			expect(response.status).toBe(200);

			const updatedSub = await webhookCtx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: subscriptionId }],
			});

			expect(updatedSub).not.toBeNull();
			expect(updatedSub!.status).toBe("canceled");
			expect(updatedSub!.cancelAtPeriodEnd).toBe(true);
			expect(updatedSub!.endedAt).not.toBeNull();

			// endedAt should be the actual termination time (now), not the cancellation request time
			expect(updatedSub!.endedAt!.getTime()).toBe(now * 1000);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/4565
	 */
	describe("webhook: non-subscription checkout session modes", () => {
		test.for(["payment", "setup"] as const)(
			"mode: %s does not call subscriptions.retrieve or onSubscriptionComplete",
			async (mode, { memory, stripeOptions }) => {
				const onSubscriptionComplete = vi.fn();
				const subscriptionsRetrieve = vi.fn();

				const webhookEvent = {
					type: "checkout.session.completed",
					data: {
						object: {
							id: `cs_4565_${mode}`,
							mode,
							subscription: null,
							customer: `cus_4565_${mode}`,
							metadata: {},
						},
					},
				};

				const stripeForTest = {
					...stripeOptions.stripeClient,
					subscriptions: {
						...stripeOptions.stripeClient.subscriptions,
						retrieve: subscriptionsRetrieve,
					},
					webhooks: {
						constructEventAsync: vi.fn().mockResolvedValue(webhookEvent),
					},
				};

				const testOptions = {
					...stripeOptions,
					stripeClient: stripeForTest as unknown as Stripe,
					subscription: {
						...stripeOptions.subscription,
						onSubscriptionComplete,
					},
				} satisfies StripeOptions;

				const { auth: webhookAuth } = await getTestInstance(
					{ database: memory, plugins: [stripe(testOptions)] },
					{ disableTestUser: true },
				);

				const response = await webhookAuth.handler(
					new Request("http://localhost:3000/api/auth/stripe/webhook", {
						method: "POST",
						headers: { "stripe-signature": "test_signature" },
						body: JSON.stringify(webhookEvent),
					}),
				);

				expect(response.status).toBe(200);
				expect(subscriptionsRetrieve).not.toHaveBeenCalled();
				expect(onSubscriptionComplete).not.toHaveBeenCalled();
			},
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12642
	 */
	describe("customer.subscription.updated exact row identity", () => {
		test("fails closed instead of falling back to another row on the same customer", async ({
			memory,
			stripeOptions,
		}) => {
			const updateEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_unmatched_b",
					customer: "cus_multi_row",
					status: "active",
					metadata: {},
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
								quantity: 3,
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			const onSubscriptionUpdate = vi.fn();
			const retrieve = vi.fn().mockResolvedValue(updateEvent.data.object);

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: {
									constructEventAsync: vi.fn().mockResolvedValue(updateEvent),
								},
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "exact-identity-fallback@email.com" },
			});
			const { id: activeRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_multi_row",
					stripeSubscriptionId: "sub_existing_a",
					status: "active",
					plan: "starter",
					seats: 1,
				},
			});
			const { id: unlinkedRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_multi_row",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(updateEvent),
				}),
			);

			expect(response.status).toBe(200);
			expect(retrieve).not.toHaveBeenCalled();
			expect(onSubscriptionUpdate).not.toHaveBeenCalled();

			const activeRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: activeRowId }],
			});
			const unlinkedRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: unlinkedRowId }],
			});
			expect(activeRow?.stripeSubscriptionId).toBe("sub_existing_a");
			expect(activeRow?.plan).toBe("starter");
			expect(unlinkedRow?.status).toBe("incomplete");
			expect(unlinkedRow?.stripeSubscriptionId).toBeUndefined();
		});

		test("matches an unbound row via metadata.subscriptionId when customer matches (including expanded customer)", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "metadata-match@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_meta_match",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			const updateEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_meta_match",
					customer: {
						id: "cus_meta_match",
						object: "customer",
					} as unknown as Stripe.Customer,
					status: "active",
					metadata: { subscriptionId: rowId, referenceId: userId },
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
								quantity: 2,
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			constructEventAsync.mockResolvedValue(updateEvent);
			retrieve.mockResolvedValue(updateEvent.data.object);

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(updateEvent),
				}),
			);

			expect(response.status).toBe(200);
			expect(onSubscriptionUpdate).toHaveBeenCalledTimes(1);

			const updated = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(updated?.stripeSubscriptionId).toBe("sub_meta_match");
			expect(updated?.plan).toBe("premium");
			expect(updated?.status).toBe("active");
			expect(updated?.seats).toBe(2);
		});

		test("fails closed when metadata.subscriptionId belongs to another customer or another Stripe subscription", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "metadata-reject@email.com" },
			});
			const { id: unboundRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_owner_a",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});
			const { id: boundRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_owner_a",
					stripeSubscriptionId: "sub_active_attempt_2",
					status: "active",
					plan: "premium",
					seats: 1,
				},
			});

			// 1) Wrong customer on metadata.subscriptionId
			const wrongCustomerEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_other_customer",
					customer: "cus_owner_b",
					status: "active",
					metadata: { subscriptionId: unboundRowId },
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			constructEventAsync.mockResolvedValueOnce(wrongCustomerEvent);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(wrongCustomerEvent),
				}),
			);

			// 2) Stale expired attempt carrying metadata.subscriptionId of a row already bound to attempt 2
			const staleAttemptEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_expired_attempt_1",
					customer: "cus_owner_a",
					status: "incomplete_expired",
					metadata: { subscriptionId: boundRowId },
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.starter }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			constructEventAsync.mockResolvedValueOnce(staleAttemptEvent);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(staleAttemptEvent),
				}),
			);

			expect(retrieve).not.toHaveBeenCalled();
			expect(onSubscriptionUpdate).not.toHaveBeenCalled();

			const unboundAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: unboundRowId }],
			});
			const boundAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: boundRowId }],
			});
			expect(unboundAfter?.status).toBe("incomplete");
			expect(unboundAfter?.stripeSubscriptionId).toBeUndefined();
			expect(boundAfter?.status).toBe("active");
			expect(boundAfter?.stripeSubscriptionId).toBe("sub_active_attempt_2");
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12255
	 */
	describe("customer.subscription.updated canonical state and ordering", () => {
		test("uses retrieved canonical subscription state so stale out-of-order snapshots cannot overwrite newer state", async ({
			memory,
			stripeOptions,
		}) => {
			const staleEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_stale_order",
					customer: "cus_stale_order",
					status: "past_due",
					cancel_at_period_end: true,
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.starter }),
								quantity: 1,
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			const canonicalSubscription = createSubscription({
				id: "sub_stale_order",
				customer: "cus_stale_order",
				status: "active",
				cancel_at_period_end: false,
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({ id: TEST_PRICES.premium }),
							quantity: 4,
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			});
			const onSubscriptionUpdate = vi.fn();
			const onSubscriptionCancel = vi.fn();
			const retrieve = vi.fn().mockResolvedValue(canonicalSubscription);

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: {
									constructEventAsync: vi.fn().mockResolvedValue(staleEvent),
								},
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
								onSubscriptionCancel,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "stale-order@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_stale_order",
					stripeSubscriptionId: "sub_stale_order",
					status: "active",
					plan: "premium",
					seats: 4,
					cancelAtPeriodEnd: false,
				},
			});

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(staleEvent),
				}),
			);

			expect(response.status).toBe(200);
			expect(retrieve).toHaveBeenCalledWith("sub_stale_order");
			expect(onSubscriptionCancel).not.toHaveBeenCalled();
			expect(onSubscriptionUpdate).toHaveBeenCalledWith(
				expect.objectContaining({
					stripeSubscription: canonicalSubscription,
					subscription: expect.objectContaining({
						status: "active",
						plan: "premium",
						seats: 4,
						cancelAtPeriodEnd: false,
					}),
				}),
			);

			const saved = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(saved?.status).toBe("active");
			expect(saved?.plan).toBe("premium");
			expect(saved?.cancelAtPeriodEnd).toBe(false);
		});

		test("skips update without falling back to stale snapshot on resource_missing, transient errors, or terminal local rows", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "retrieve-errors@email.com" },
			});
			const { id: activeId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_err",
					stripeSubscriptionId: "sub_err",
					status: "active",
					plan: "premium",
					seats: 2,
				},
			});
			const { id: canceledId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_term",
					stripeSubscriptionId: "sub_term",
					status: "canceled",
					plan: "starter",
					seats: 1,
				},
			});

			const staleEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_err",
					customer: "cus_err",
					status: "past_due",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.starter }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);

			// 1) resource_missing
			constructEventAsync.mockResolvedValueOnce(staleEvent);
			retrieve.mockRejectedValueOnce(
				Object.assign(new Error("No such subscription"), {
					code: "resource_missing",
				}),
			);
			const resMissing = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(staleEvent),
				}),
			);
			expect(resMissing.status).toBe(200);

			// 2) transient API error propagates as non-2xx so Stripe retries
			constructEventAsync.mockResolvedValueOnce(staleEvent);
			retrieve.mockRejectedValueOnce(new Error("Stripe 503"));
			const resTransient = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(staleEvent),
				}),
			);
			expect(resTransient.status).toBe(400);

			// 3) terminal local row must not regress to active
			const reviveEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_term",
					customer: "cus_term",
					status: "active",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			constructEventAsync.mockResolvedValueOnce(reviveEvent);
			retrieve.mockResolvedValueOnce(reviveEvent.data.object);
			const resRevive = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(reviveEvent),
				}),
			);
			expect(resRevive.status).toBe(200);

			expect(onSubscriptionUpdate).not.toHaveBeenCalled();

			const activeAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: activeId }],
			});
			const canceledAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: canceledId }],
			});
			expect(activeAfter?.status).toBe("active");
			expect(activeAfter?.plan).toBe("premium");
			expect(canceledAfter?.status).toBe("canceled");
		});

		test("does not overwrite a row that becomes canceled while subscriptions.retrieve is in flight", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();
			const constructEventAsync = vi.fn();
			let resolveRetrieve!: (sub: Stripe.Subscription) => void;
			const retrieve = vi.fn(
				() =>
					new Promise<Stripe.Subscription>((resolve) => {
						resolveRetrieve = resolve;
					}),
			);

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "concurrent-delete@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_race",
					stripeSubscriptionId: "sub_race",
					status: "active",
					plan: "starter",
					seats: 1,
				},
			});

			const updateEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_race",
					customer: "cus_race",
					status: "active",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);
			const deleteEvent = createSubscriptionEvent(
				"customer.subscription.deleted",
				{
					id: "sub_race",
					customer: "cus_race",
					status: "canceled",
				},
			);

			constructEventAsync.mockResolvedValueOnce(updateEvent);
			const updatePromise = testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(updateEvent),
				}),
			);

			// Wait until subscriptions.retrieve has been called and is paused
			await vi.waitFor(() => {
				expect(retrieve).toHaveBeenCalledTimes(1);
			});

			// Concurrent deletion webhook commits status: "canceled" while retrieve is in flight
			constructEventAsync.mockResolvedValueOnce(deleteEvent);
			const deleteRes = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(deleteEvent),
				}),
			);
			expect(deleteRes.status).toBe(200);

			// Now resolve the earlier retrieve with pre-cancellation active state
			resolveRetrieve(updateEvent.data.object as Stripe.Subscription);
			const updateRes = await updatePromise;
			expect(updateRes.status).toBe(200);
			expect(onSubscriptionUpdate).not.toHaveBeenCalled();

			const saved = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(saved?.status).toBe("canceled");
			expect(saved?.plan).toBe("starter");
		});

		test("does not overwrite a row that is concurrently rebound to another Stripe subscription while subscriptions.retrieve is in flight", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionUpdate = vi.fn();
			const constructEventAsync = vi.fn();
			let resolveRetrieve!: (sub: Stripe.Subscription) => void;
			const retrieve = vi.fn(
				() =>
					new Promise<Stripe.Subscription>((resolve) => {
						resolveRetrieve = resolve;
					}),
			);

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionUpdate,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "concurrent-rebind@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_rebind_race",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			const attemptAUpdateEvent = createSubscriptionEvent(
				"customer.subscription.updated",
				{
					id: "sub_attempt_a",
					customer: "cus_rebind_race",
					status: "incomplete_expired",
					metadata: { subscriptionId: rowId, referenceId: userId },
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.starter }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				},
			);

			constructEventAsync.mockResolvedValueOnce(attemptAUpdateEvent);
			const updatePromise = testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(attemptAUpdateEvent),
				}),
			);

			await vi.waitFor(() => {
				expect(retrieve).toHaveBeenCalledTimes(1);
			});

			// Concurrent checkout rebinds the row to sub_attempt_b while retrieve is in flight
			await ctx.adapter.update({
				model: "subscription",
				update: {
					stripeSubscriptionId: "sub_attempt_b",
					status: "active",
					plan: "premium",
				},
				where: [{ field: "id", value: rowId }],
			});

			resolveRetrieve(attemptAUpdateEvent.data.object as Stripe.Subscription);
			const updateRes = await updatePromise;
			expect(updateRes.status).toBe(200);
			expect(onSubscriptionUpdate).not.toHaveBeenCalled();

			const saved = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(saved?.stripeSubscriptionId).toBe("sub_attempt_b");
			expect(saved?.status).toBe("active");
			expect(saved?.plan).toBe("premium");
		});
	});

	/**
	 * @see https://docs.stripe.com/payments/checkout/fulfill-orders#delayed-notification
	 */
	describe("delayed-notification checkout gating and async payment webhooks", () => {
		test("keeps unpaid checkout.session.completed pending and activates on checkout.session.async_payment_succeeded", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionComplete = vi.fn();
			const onTrialStart = vi.fn();
			const onEvent = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							onEvent,
							subscription: {
								...stripeOptions.subscription,
								plans: [
									{
										name: "starter",
										priceId: TEST_PRICES.starter,
										freeTrial: { days: 7, onTrialStart },
									},
									{
										name: "premium",
										priceId: TEST_PRICES.premium,
									},
								],
								onSubscriptionComplete,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "delayed-debit@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_sepa",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			// 1) checkout.session.completed arrives with payment_status: "unpaid"
			const unpaidCompletedEvent = {
				id: "evt_unpaid_completed",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_sepa_1",
						mode: "subscription",
						payment_status: "unpaid",
						customer: "cus_sepa",
						subscription: "sub_sepa_1",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: rowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(unpaidCompletedEvent);
			const unpaidRes = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(unpaidCompletedEvent),
				}),
			);

			expect(unpaidRes.status).toBe(200);
			expect(retrieve).not.toHaveBeenCalled();
			expect(onSubscriptionComplete).not.toHaveBeenCalled();
			expect(onTrialStart).not.toHaveBeenCalled();
			expect(onEvent).toHaveBeenCalledWith(unpaidCompletedEvent);

			const afterUnpaid = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(afterUnpaid?.status).toBe("incomplete");
			expect(afterUnpaid?.stripeSubscriptionId).toBeUndefined();

			// 2) Transient Stripe API error on async_payment_succeeded returns non-2xx so Stripe retries
			const asyncSucceededEvent = {
				id: "evt_async_succeeded",
				type: "checkout.session.async_payment_succeeded",
				data: {
					object: {
						id: "cs_sepa_1",
						mode: "subscription",
						payment_status: "paid",
						customer: { id: "cus_sepa", object: "customer" },
						subscription: { id: "sub_sepa_1", object: "subscription" },
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: rowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(asyncSucceededEvent);
			retrieve.mockRejectedValueOnce(new Error("Stripe 503"));
			const transientRes = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(asyncSucceededEvent),
				}),
			);
			expect(transientRes.status).toBe(400);
			expect(onSubscriptionComplete).not.toHaveBeenCalled();

			// 3) Retry succeeds and activates the subscription
			const settledSub = createSubscription({
				id: "sub_sepa_1",
				customer: "cus_sepa",
				status: "active",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({ id: TEST_PRICES.premium }),
							quantity: 2,
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			});
			constructEventAsync.mockResolvedValueOnce(asyncSucceededEvent);
			retrieve.mockResolvedValueOnce(settledSub);
			const paidRes = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(asyncSucceededEvent),
				}),
			);

			expect(paidRes.status).toBe(200);
			expect(retrieve).toHaveBeenCalledWith("sub_sepa_1");
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(1);

			const afterPaid = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(afterPaid?.status).toBe("active");
			expect(afterPaid?.plan).toBe("premium");
			expect(afterPaid?.seats).toBe(2);
			expect(afterPaid?.stripeSubscriptionId).toBe("sub_sepa_1");

			// 4) Out-of-order replay of unpaid completed does not downgrade the active row
			constructEventAsync.mockResolvedValueOnce(unpaidCompletedEvent);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(unpaidCompletedEvent),
				}),
			);
			const afterLateUnpaid = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(afterLateUnpaid?.status).toBe("active");
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(1);
		});

		test("allows checkout.session.completed with payment_status: no_payment_required", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionComplete = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionComplete,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "trial-checkout@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_trial_npr",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			const now = Math.floor(Date.now() / 1000);
			const trialingSub = createSubscription({
				id: "sub_trial_npr",
				customer: "cus_trial_npr",
				status: "trialing",
				trial_start: now,
				trial_end: now + 7 * 86400,
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({ id: TEST_PRICES.starter }),
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			});
			const event = {
				id: "evt_npr",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_npr",
						mode: "subscription",
						payment_status: "no_payment_required",
						customer: "cus_trial_npr",
						subscription: "sub_trial_npr",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: rowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(event);
			retrieve.mockResolvedValueOnce(trialingSub);

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(event),
				}),
			);

			expect(response.status).toBe(200);
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(1);
			const saved = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(saved?.status).toBe("trialing");
			expect(saved?.stripeSubscriptionId).toBe("sub_trial_npr");
		});

		test("syncs canonical non-active status on checkout.session.async_payment_failed without deleting the row or activating", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionComplete = vi.fn();
			const onEvent = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							onEvent,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionComplete,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "async-failed@email.com" },
			});
			const { id: failedRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_fail",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});
			const { id: activeRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_fail",
					stripeSubscriptionId: "sub_already_paid",
					status: "active",
					plan: "premium",
					seats: 1,
				},
			});

			// 1) Failed async payment whose Stripe subscription transitioned to incomplete_expired
			const failedEvent = {
				id: "evt_async_failed",
				type: "checkout.session.async_payment_failed",
				data: {
					object: {
						id: "cs_fail_1",
						mode: "subscription",
						payment_status: "unpaid",
						customer: "cus_fail",
						subscription: "sub_fail_1",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: failedRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(failedEvent);
			retrieve.mockResolvedValueOnce(
				createSubscription({
					id: "sub_fail_1",
					customer: "cus_fail",
					status: "incomplete_expired",
				}),
			);
			const res1 = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(failedEvent),
				}),
			);
			expect(res1.status).toBe(200);
			expect(onEvent).toHaveBeenCalledWith(failedEvent);

			const failedRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: failedRowId }],
			});
			expect(failedRow).not.toBeNull();
			expect(failedRow?.status).toBe("incomplete_expired");
			expect(failedRow?.stripeSubscriptionId).toBe("sub_fail_1");

			// 2) Failed async payment referencing an already-active row must not downgrade it
			const staleFailForActive = {
				id: "evt_async_failed_active",
				type: "checkout.session.async_payment_failed",
				data: {
					object: {
						id: "cs_fail_2",
						mode: "subscription",
						payment_status: "unpaid",
						customer: "cus_fail",
						subscription: "sub_old_attempt",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: activeRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(staleFailForActive);
			const res2 = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(staleFailForActive),
				}),
			);
			expect(res2.status).toBe(200);
			expect(onSubscriptionComplete).not.toHaveBeenCalled();

			const activeRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: activeRowId }],
			});
			expect(activeRow?.status).toBe("active");
			expect(activeRow?.stripeSubscriptionId).toBe("sub_already_paid");
		});

		test("fails closed on checkout.session.completed when customer or referenceId mismatches the local row", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionComplete = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionComplete,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "checkout-mismatch@email.com" },
			});
			const { id: rowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_legit",
					status: "incomplete",
					plan: "starter",
					seats: 1,
				},
			});

			const mismatchedCustomerEvent = {
				id: "evt_mismatch_cus",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_mismatch",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_other",
						subscription: "sub_other",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: rowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(mismatchedCustomerEvent);

			const response = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(mismatchedCustomerEvent),
				}),
			);

			expect(response.status).toBe(200);
			expect(retrieve).not.toHaveBeenCalled();
			expect(onSubscriptionComplete).not.toHaveBeenCalled();

			const rowAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: rowId }],
			});
			expect(rowAfter?.status).toBe("incomplete");
			expect(rowAfter?.stripeSubscriptionId).toBeUndefined();
		});

		test("rebinds a stale local active row when its prior Stripe subscription is terminal, but never overwrites a live Stripe subscription", async ({
			memory,
			stripeOptions,
		}) => {
			const onSubscriptionComplete = vi.fn();
			const constructEventAsync = vi.fn();
			const retrieve = vi.fn();

			const { auth: testAuth } = await getTestInstance(
				{
					database: memory,
					plugins: [
						stripe({
							...stripeOptions,
							stripeClient: {
								...stripeOptions.stripeClient,
								subscriptions: {
									...stripeOptions.stripeClient.subscriptions,
									retrieve,
								},
								webhooks: { constructEventAsync },
							} as unknown as Stripe,
							subscription: {
								...stripeOptions.subscription,
								onSubscriptionComplete,
							},
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await testAuth.$context;
			const { id: userId } = await ctx.adapter.create({
				model: "user",
				data: { email: "rebind-checkout@email.com" },
			});
			const { id: staleRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_rebind",
					stripeSubscriptionId: "sub_canceled_missed",
					status: "active",
					plan: "starter",
					seats: 1,
				},
			});
			const { id: liveRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_rebind",
					stripeSubscriptionId: "sub_live_past_due",
					status: "past_due",
					plan: "starter",
					seats: 1,
				},
			});

			// 1) Stale local row (sub_canceled_missed is canceled in Stripe) rebinds to new paid sub_new_paid
			const rebindEvent = {
				id: "evt_rebind_paid",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_rebind_paid",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_rebind",
						subscription: "sub_new_paid",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: staleRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(rebindEvent);
			retrieve
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_new_paid",
						customer: "cus_rebind",
						status: "active",
						items: {
							object: "list",
							data: [
								createSubscriptionItem({
									price: createPrice({ id: TEST_PRICES.premium }),
								}),
							],
							has_more: false,
							url: "/v1/subscription_items",
						},
					}),
				)
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_canceled_missed",
						customer: "cus_rebind",
						status: "canceled",
					}),
				);

			const res1 = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(rebindEvent),
				}),
			);
			expect(res1.status).toBe(200);
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(1);

			const reboundRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: staleRowId }],
			});
			expect(reboundRow?.stripeSubscriptionId).toBe("sub_new_paid");
			expect(reboundRow?.plan).toBe("premium");
			expect(reboundRow?.status).toBe("active");

			// 2) Replayed terminal checkout (sub_old_dead) must NOT overwrite liveRow bound to sub_live_past_due
			const terminalReplayEvent = {
				id: "evt_terminal_replay",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_old_dead",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_rebind",
						subscription: "sub_old_dead",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: liveRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(terminalReplayEvent);
			retrieve.mockResolvedValueOnce(
				createSubscription({
					id: "sub_old_dead",
					customer: "cus_rebind",
					status: "canceled",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.starter }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				}),
			);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(terminalReplayEvent),
				}),
			);

			// 3) Paid checkout for sub_second must NOT overwrite liveRow while sub_live_past_due is still live in Stripe
			const conflictingPaidEvent = {
				id: "evt_conflicting_paid",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_conflicting_paid",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_rebind",
						subscription: "sub_second",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: liveRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(conflictingPaidEvent);
			retrieve
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_second",
						customer: "cus_rebind",
						status: "active",
						items: {
							object: "list",
							data: [
								createSubscriptionItem({
									price: createPrice({ id: TEST_PRICES.premium }),
								}),
							],
							has_more: false,
							url: "/v1/subscription_items",
						},
					}),
				)
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_live_past_due",
						customer: "cus_rebind",
						status: "past_due",
					}),
				);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(conflictingPaidEvent),
				}),
			);

			expect(onSubscriptionComplete).toHaveBeenCalledTimes(1);
			const liveRowAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: liveRowId }],
			});
			expect(liveRowAfter?.stripeSubscriptionId).toBe("sub_live_past_due");
			expect(liveRowAfter?.status).toBe("past_due");
			expect(liveRowAfter?.plan).toBe("starter");

			// 4) Reused row marked incomplete_expired by expired attempt A still rebinds when attempt B completes paid
			const { id: expiredAttemptRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_rebind",
					stripeSubscriptionId: "sub_attempt_a_expired",
					status: "incomplete_expired",
					plan: "starter",
					seats: 1,
				},
			});
			const attemptBPaidEvent = {
				id: "evt_attempt_b_paid",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_attempt_b",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_rebind",
						subscription: "sub_attempt_b_paid",
						client_reference_id: userId,
						metadata: {
							referenceId: userId,
							subscriptionId: expiredAttemptRowId,
						},
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(attemptBPaidEvent);
			retrieve
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_attempt_b_paid",
						customer: "cus_rebind",
						status: "active",
						items: {
							object: "list",
							data: [
								createSubscriptionItem({
									price: createPrice({ id: TEST_PRICES.premium }),
								}),
							],
							has_more: false,
							url: "/v1/subscription_items",
						},
					}),
				)
				.mockResolvedValueOnce(
					createSubscription({
						id: "sub_attempt_a_expired",
						customer: "cus_rebind",
						status: "incomplete_expired",
					}),
				);
			const resAttemptB = await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(attemptBPaidEvent),
				}),
			);
			expect(resAttemptB.status).toBe(200);
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(2);

			const attemptBRow = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: expiredAttemptRowId }],
			});
			expect(attemptBRow?.stripeSubscriptionId).toBe("sub_attempt_b_paid");
			expect(attemptBRow?.status).toBe("active");
			expect(attemptBRow?.plan).toBe("premium");

			// 5) Locally canceled row is never overwritten by a checkout for another subscription
			const { id: canceledRowId } = await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: userId,
					stripeCustomerId: "cus_rebind",
					stripeSubscriptionId: "sub_previously_canceled",
					status: "canceled",
					plan: "starter",
					seats: 1,
				},
			});
			const reviveCanceledEvent = {
				id: "evt_revive_canceled",
				type: "checkout.session.completed",
				data: {
					object: {
						id: "cs_revive_canceled",
						mode: "subscription",
						payment_status: "paid",
						customer: "cus_rebind",
						subscription: "sub_attempt_c",
						client_reference_id: userId,
						metadata: { referenceId: userId, subscriptionId: canceledRowId },
					},
				},
			};
			constructEventAsync.mockResolvedValueOnce(reviveCanceledEvent);
			retrieve.mockResolvedValueOnce(
				createSubscription({
					id: "sub_attempt_c",
					customer: "cus_rebind",
					status: "active",
					items: {
						object: "list",
						data: [
							createSubscriptionItem({
								price: createPrice({ id: TEST_PRICES.premium }),
							}),
						],
						has_more: false,
						url: "/v1/subscription_items",
					},
				}),
			);
			await testAuth.handler(
				new Request("http://localhost:3000/api/auth/stripe/webhook", {
					method: "POST",
					headers: { "stripe-signature": "test_signature" },
					body: JSON.stringify(reviveCanceledEvent),
				}),
			);
			expect(onSubscriptionComplete).toHaveBeenCalledTimes(2);

			const canceledRowAfter = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: canceledRowId }],
			});
			expect(canceledRowAfter?.status).toBe("canceled");
			expect(canceledRowAfter?.stripeSubscriptionId).toBe(
				"sub_previously_canceled",
			);
		});
	});
});
