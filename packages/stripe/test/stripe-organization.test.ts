import { organizationClient } from "better-auth/client/plugins";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import type Stripe from "stripe";
import { describe, expect, vi } from "vitest";
import { stripe } from "../src";
import { stripeClient } from "../src/client";
import type { StripeOptions, Subscription } from "../src/types";
import {
	createPrice,
	createSubscriptionEvent,
	createSubscriptionItem,
} from "./_factories";
import type { StripeMock } from "./_fixtures";
import {
	asyncList,
	test as baseTest,
	createStripeMock,
	TEST_LOOKUP_KEYS,
	TEST_PRICES,
	TEST_WEBHOOK_SECRET,
} from "./_fixtures";

const test = baseTest.extend<{
	stripeMock: ReturnType<typeof createStripeMock>;
}>({
	stripeMock: async ({}, use) => {
		await use(
			createStripeMock({
				customerId: "cus_org_mock123",
				customerEmail: "org@email.com",
				checkoutSessionId: "cs_mock123",
			}),
		);
	},
});

const buildOrgStripeOptions = (mock: StripeMock) =>
	({
		stripeClient: mock as unknown as Stripe,
		stripeWebhookSecret: TEST_WEBHOOK_SECRET,
		createCustomerOnSignUp: false,
		organization: { enabled: true as const },
		subscription: {
			enabled: true as const,
			plans: [
				{
					priceId: TEST_PRICES.starter,
					name: "starter",
					lookupKey: TEST_LOOKUP_KEYS.starter,
				},
				{
					priceId: TEST_PRICES.premium,
					name: "premium",
					lookupKey: TEST_LOOKUP_KEYS.premium,
				},
			],
			authorizeReference: async () => true,
		},
	}) satisfies StripeOptions;

describe("stripe - organization customer", () => {
	const testUser = {
		email: "test@email.com",
		password: "password",
		name: "Test User",
	};

	test("should create a Stripe customer for organization when upgrading subscription", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const onCustomerCreate = vi.fn();
		const stripeOptionsWithOrgCallback: StripeOptions = {
			...orgStripeOptions,
			organization: {
				...orgStripeOptions.organization,
				onCustomerCreate,
			},
		};

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(stripeOptionsWithOrgCallback)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Create user and organization
		await client.signUp.email(
			{ ...testUser, email: "org-customer-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-customer-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Test Organization",
			slug: "test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Upgrade subscription for organization
		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		expect(res.data?.url).toBeDefined();

		// Verify Stripe customer was created for org
		expect(stripeMock.customers.create).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Test Organization",
				metadata: expect.objectContaining({
					organizationId: orgId,
					customerType: "organization",
				}),
			}),
		);

		// Verify org was updated with stripeCustomerId
		const updatedOrg = await ctx.adapter.findOne<{
			id: string;
			stripeCustomerId?: string;
		}>({
			model: "organization",
			where: [{ field: "id", value: orgId }],
		});
		expect(updatedOrg?.stripeCustomerId).toBe("cus_org_mock123");

		// Verify callback was called
		expect(onCustomerCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				stripeCustomer: expect.objectContaining({ id: "cus_org_mock123" }),
				organization: expect.objectContaining({
					id: orgId,
					stripeCustomerId: "cus_org_mock123",
				}),
			}),
			expect.anything(),
		);
	});

	test("should use existing Stripe customer ID from organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Create user and organization with existing stripeCustomerId
		await client.signUp.email(
			{ ...testUser, email: "org-existing-customer@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-existing-customer@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Existing Stripe Org",
			slug: "existing-stripe-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with existing stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_existing_org_123" },
			where: [{ field: "id", value: orgId }],
		});

		await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		// Should NOT create a new Stripe customer
		expect(stripeMock.customers.create).not.toHaveBeenCalled();

		// Should use existing customer ID in checkout
		expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({
				customer: "cus_existing_org_123",
			}),
			undefined,
		);
	});

	test("should call getCustomerCreateParams when creating org customer", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const getCustomerCreateParams = vi.fn().mockResolvedValue({
			email: "billing@org.com",
			description: "Custom org description",
		});

		const stripeOptionsWithParams: StripeOptions = {
			...orgStripeOptions,
			organization: {
				...orgStripeOptions.organization,
				getCustomerCreateParams,
			},
		};

		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(stripeOptionsWithParams)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);

		await client.signUp.email(
			{ ...testUser, email: "org-params-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-params-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Params Test Org",
			slug: "params-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		// Verify getCustomerCreateParams was called with org
		expect(getCustomerCreateParams).toHaveBeenCalled();
		const callArgs = getCustomerCreateParams.mock.calls[0]!;
		expect(callArgs[0]).toMatchObject({ id: orgId });

		// Verify custom params were passed to Stripe
		expect(stripeMock.customers.create).toHaveBeenCalledWith(
			expect.objectContaining({
				email: "billing@org.com",
				description: "Custom org description",
			}),
		);
	});

	test("should create billing portal for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "org-portal-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-portal-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Portal Test Org",
			slug: "portal-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_portal_org_123" },
			where: [{ field: "id", value: orgId }],
		});

		// Create a subscription for the org
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_portal_org_123",
				status: "active",
				plan: "starter",
			},
		});

		const res = await client.subscription.billingPortal({
			customerType: "organization",
			referenceId: orgId,
			returnUrl: "/dashboard",
			fetchOptions: { headers },
		});

		expect(res.data?.url).toBe("https://billing.stripe.com/mock");
		expect(stripeMock.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({
				customer: "cus_portal_org_123",
			}),
		);
	});

	test("should cancel subscription for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		stripeMock.subscriptions.retrieve.mockResolvedValueOnce({
			id: "sub_org_cancel_123",
			status: "active",
			cancel_at_period_end: false,
		});

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "org-cancel-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-cancel-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Cancel Test Org",
			slug: "cancel-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_cancel_org_123" },
			where: [{ field: "id", value: orgId }],
		});

		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_cancel_org_123",
				stripeSubscriptionId: "sub_org_cancel_123",
				status: "active",
				plan: "starter",
			},
		});

		const res = await client.subscription.cancel({
			customerType: "organization",
			referenceId: orgId,
			returnUrl: "/dashboard",
			fetchOptions: { headers },
		});

		expect(res.data?.url).toBeDefined();
		expect(stripeMock.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({
				customer: "cus_cancel_org_123",
				flow_data: expect.objectContaining({
					type: "subscription_cancel",
					subscription_cancel: {
						subscription: "sub_org_cancel_123",
					},
				}),
			}),
		);
	});

	// A query referenceId is resolved by the middleware, so the handler must act on
	// it and not fall back to the active org.
	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-h3rm-78g3-j7cp
	 */
	test("should act on the resolved reference id, not the active organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		// Lets the cancel succeed against the active org's sub if it is wrongly resolved.
		stripeMock.subscriptions.retrieve.mockResolvedValueOnce({
			id: "sub_other_org",
			status: "active",
			cancel_at_period_end: false,
		});
		let authorizedOrgId = "";
		const scopedOptions: StripeOptions = {
			...orgStripeOptions,
			subscription: {
				...orgStripeOptions.subscription,
				// Only the org the caller owns is authorized.
				authorizeReference: async ({ referenceId }) =>
					referenceId === authorizedOrgId,
			},
		};

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(scopedOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "cross-tenant-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "cross-tenant-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Authorized org, passed via the query string.
		const ownedOrg = await client.organization.create({
			name: "Owned Org",
			slug: "owned-org",
			fetchOptions: { headers },
		});
		authorizedOrgId = ownedOrg.data?.id as string;

		// Unauthorized org, but the active one with a live subscription.
		const otherOrg = await client.organization.create({
			name: "Other Org",
			slug: "other-org",
			fetchOptions: { headers },
		});
		const otherOrgId = otherOrg.data?.id as string;
		await client.organization.setActive({
			organizationId: otherOrgId,
			fetchOptions: { headers },
		});
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_other_org" },
			where: [{ field: "id", value: otherOrgId }],
		});
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: otherOrgId,
				stripeCustomerId: "cus_other_org",
				stripeSubscriptionId: "sub_other_org",
				status: "active",
				plan: "starter",
			},
		});

		const res = await client.subscription.cancel({
			customerType: "organization",
			returnUrl: "/dashboard",
			fetchOptions: { headers, query: { referenceId: authorizedOrgId } },
		});

		// Targets the authorized owned org (no subscription), never the active org.
		expect(res.error?.code).toBe("SUBSCRIPTION_NOT_FOUND");
		expect(stripeMock.billingPortal.sessions.create).not.toHaveBeenCalledWith(
			expect.objectContaining({
				flow_data: expect.objectContaining({
					subscription_cancel: { subscription: "sub_other_org" },
				}),
			}),
		);
	});

	test("should restore subscription for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		stripeMock.subscriptions.retrieve.mockResolvedValueOnce({
			id: "sub_org_restore_123",
			status: "active",
			cancel_at_period_end: true,
			cancel_at: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
		});
		stripeMock.subscriptions.update.mockResolvedValueOnce({
			id: "sub_org_restore_123",
			status: "active",
			cancel_at_period_end: false,
		});

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "org-restore-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-restore-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Restore Test Org",
			slug: "restore-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_restore_org_123" },
			where: [{ field: "id", value: orgId }],
		});

		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_restore_org_123",
				stripeSubscriptionId: "sub_org_restore_123",
				status: "active",
				plan: "starter",
				cancelAtPeriodEnd: true,
				canceledAt: new Date(),
			},
		});

		const res = await client.subscription.restore({
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		expect(res.data).toBeDefined();
		// Note: Stripe API doesn't accept both cancel_at and cancel_at_period_end simultaneously
		expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
			"sub_org_restore_123",
			expect.objectContaining({
				cancel_at: "",
			}),
		);

		// Verify subscription was updated in DB
		const updatedSub = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "referenceId", value: orgId }],
		});
		expect(updatedSub?.cancelAtPeriodEnd).toBe(false);
		expect(updatedSub?.canceledAt).toBeNull();
	});

	test("should list subscriptions for organization", async ({ stripeMock }) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "org-list-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-list-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "List Test Org",
			slug: "list-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_list_org_123" },
			where: [{ field: "id", value: orgId }],
		});

		// Create subscription for org
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_list_org_123",
				stripeSubscriptionId: "sub_org_list_123",
				status: "active",
				plan: "starter",
			},
		});

		const res = await client.subscription.list({
			query: {
				customerType: "organization",
				referenceId: orgId,
			},
			fetchOptions: { headers },
		});

		expect(res.data?.length).toBe(1);
		expect(res.data?.[0]).toMatchObject({
			referenceId: orgId,
			plan: "starter",
			status: "active",
		});
	});

	test("should handle webhook for organization subscription created from dashboard", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const mockEvent = createSubscriptionEvent("customer.subscription.created", {
			id: "sub_org_webhook_123",
			customer: "cus_org_webhook_123",
			items: {
				object: "list",
				data: [
					createSubscriptionItem({
						price: createPrice({
							id: TEST_PRICES.starter,
							lookup_key: null,
						}),
						quantity: 5,
					}),
				],
				has_more: false,
				url: "/v1/subscription_items",
			},
		});

		const stripeForOrgWebhook = {
			...stripeMock,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockEvent),
			},
		};

		const testOrgWebhookOptions: StripeOptions = {
			...orgStripeOptions,
			stripeClient: stripeForOrgWebhook as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
		};

		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(testOrgWebhookOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Sign up and sign in
		await client.signUp.email(
			{ ...testUser, email: "org-webhook-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-webhook-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Webhook Test Org",
			slug: "webhook-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_webhook_123" },
			where: [{ field: "id", value: orgId }],
		});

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

		const response = await auth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was created for organization
		const subscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_org_webhook_123" }],
		});

		expect(subscription).toBeDefined();
		expect(subscription?.referenceId).toBe(orgId);
		expect(subscription?.stripeCustomerId).toBe("cus_org_webhook_123");
		expect(subscription?.status).toBe("active");
		expect(subscription?.plan).toBe("starter");
		expect(subscription?.seats).toBe(5);
	});

	test("should not allow cross-organization subscription operations", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		// Track which org is being accessed
		let otherOrgIdForCheck: string = "";

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [
					organization(),
					stripe({
						...orgStripeOptions,
						subscription: {
							...orgStripeOptions.subscription,
							authorizeReference: async ({ referenceId }) => {
								// Simulate member check: only allow if user is member of org
								// For test, we'll return false for the "other" org
								return referenceId !== otherOrgIdForCheck;
							},
						},
					}),
				],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		await client.signUp.email(
			{ ...testUser, email: "cross-org-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "cross-org-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create user's organization via client
		const userOrg = await client.organization.create({
			name: "User Org",
			slug: "user-org",
			fetchOptions: { headers },
		});

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_user_org" },
			where: [{ field: "id", value: userOrg.data?.id as string }],
		});

		// Create other organization via client
		const { id: otherOrgId } = await ctx.adapter.create({
			model: "organization",
			data: {
				name: "Other Org",
				slug: "other-org",
				stripeCustomerId: "cus_other_org",
				createdAt: new Date(),
			},
		});
		otherOrgIdForCheck = otherOrgId;

		// Create subscription for other org
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: otherOrgId,
				stripeCustomerId: "cus_other_org",
				stripeSubscriptionId: "sub_other_org",
				status: "active",
				plan: "starter",
			},
		});

		// Try to cancel other org's subscription - authorizeReference returns false for org_other
		const cancelRes = await client.subscription.cancel({
			customerType: "organization",
			referenceId: otherOrgId,
			returnUrl: "/dashboard",
			fetchOptions: { headers },
		});

		// authorizeReference returns false -> UNAUTHORIZED from middleware
		expect(cancelRes.error?.code).toBe("UNAUTHORIZED");
	});

	test("should reject organization subscription when authorizeReference is not configured", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const stripeOptionsWithoutOrg: StripeOptions = {
			...orgStripeOptions,
			organization: undefined, // Disable organization support
			subscription: {
				...orgStripeOptions.subscription,
				// Remove authorizeReference so middleware can check organization.enabled
				authorizeReference: undefined,
			},
		};

		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [stripe(stripeOptionsWithoutOrg)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [stripeClient({ subscription: true })],
				},
			},
		);

		await client.signUp.email(
			{ ...testUser, email: "org-disabled-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-disabled-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Try to upgrade with organization customerType when organization is not enabled.
		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: "fake-org-id",
			fetchOptions: { headers },
		});

		expect(res.error?.code).toBe("ORGANIZATION_SUBSCRIPTION_NOT_ENABLED");
	});

	test("should keep user and organization subscriptions separate", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		const userRes = await client.signUp.email(
			{ ...testUser, email: "separate-sub-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "separate-sub-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Separate Sub Org",
			slug: "separate-sub-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_separate_org" },
			where: [{ field: "id", value: orgId }],
		});

		// Create user subscription
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: userRes.user.id,
				stripeCustomerId: "cus_user_123",
				stripeSubscriptionId: "sub_user_123",
				status: "active",
				plan: "starter",
			},
		});

		// Create org subscription
		await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_separate_org",
				stripeSubscriptionId: "sub_org_123",
				status: "active",
				plan: "premium",
			},
		});

		// List user subscriptions
		const userSubs = await client.subscription.list({
			fetchOptions: { headers },
		});

		// List org subscriptions
		const orgSubs = await client.subscription.list({
			query: {
				customerType: "organization",
				referenceId: orgId,
			},
			fetchOptions: { headers },
		});

		expect(userSubs.data?.length).toBe(1);
		expect(userSubs.data?.[0]?.plan).toBe("starter");
		expect(userSubs.data?.[0]?.referenceId).toBe(userRes.user.id);

		expect(orgSubs.data?.length).toBe(1);
		expect(orgSubs.data?.[0]?.plan).toBe("premium");
		expect(orgSubs.data?.[0]?.referenceId).toBe(orgId);
	});

	test("should handle customer.subscription.updated webhook for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const onSubscriptionUpdate = vi.fn();
		const onSubscriptionCancel = vi.fn();

		const mockUpdateEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_org_update_123",
				customer: "cus_org_update_123",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: "price_premium_123", // Different price ID
								lookup_key: TEST_LOOKUP_KEYS.premium, // Matches premium plan
							}),
							quantity: 10,
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);

		const stripeForOrgUpdateWebhook = {
			...stripeMock,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockUpdateEvent),
			},
		};

		const testOrgUpdateWebhookOptions: StripeOptions = {
			...orgStripeOptions,
			stripeClient: stripeForOrgUpdateWebhook as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...orgStripeOptions.subscription,
				onSubscriptionUpdate,
				onSubscriptionCancel,
			},
		};

		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(testOrgUpdateWebhookOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Sign up and sign in
		await client.signUp.email(
			{ ...testUser, email: "org-update-webhook-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-update-webhook-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Update Webhook Test Org",
			slug: "update-webhook-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_update_123" },
			where: [{ field: "id", value: orgId }],
		});

		// Create existing subscription for org
		const { id: subId } = await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_org_update_123",
				stripeSubscriptionId: "sub_org_update_123",
				status: "active",
				plan: "starter",
				seats: 5,
			},
		});

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockUpdateEvent),
			},
		);

		const response = await auth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was updated
		const updatedSubscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "id", value: subId }],
		});

		expect(updatedSubscription).toBeDefined();
		expect(updatedSubscription?.plan).toBe("premium");
		expect(updatedSubscription?.seats).toBe(10);
		expect(updatedSubscription?.status).toBe("active");

		// Verify callback was called
		expect(onSubscriptionUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				subscription: expect.objectContaining({
					referenceId: orgId,
					plan: "premium",
				}),
			}),
		);
	});

	test("should handle customer.subscription.updated webhook with cancellation for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const onSubscriptionCancel = vi.fn();

		const cancelAt = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
		const mockCancelEvent = createSubscriptionEvent(
			"customer.subscription.updated",
			{
				id: "sub_org_cancel_webhook_123",
				customer: "cus_org_cancel_webhook_123",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
								lookup_key: null,
							}),
							quantity: 5,
							current_period_end: cancelAt,
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
				cancel_at_period_end: true,
				cancel_at: cancelAt,
				canceled_at: Math.floor(Date.now() / 1000),
				cancellation_details: {
					reason: "cancellation_requested",
					comment: "User requested cancellation",
					feedback: null,
					feedback_option: null,
				},
			},
		);

		const stripeForOrgCancelWebhook = {
			...stripeMock,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockCancelEvent),
			},
		};

		const testOrgCancelWebhookOptions: StripeOptions = {
			...orgStripeOptions,
			stripeClient: stripeForOrgCancelWebhook as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...orgStripeOptions.subscription,
				onSubscriptionCancel,
			},
		};

		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(testOrgCancelWebhookOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Sign up and sign in
		await client.signUp.email(
			{ ...testUser, email: "org-cancel-webhook-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-cancel-webhook-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Cancel Webhook Test Org",
			slug: "cancel-webhook-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_cancel_webhook_123" },
			where: [{ field: "id", value: orgId }],
		});

		// Create subscription (not yet marked as pending cancel)
		const { id: subId } = await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_org_cancel_webhook_123",
				stripeSubscriptionId: "sub_org_cancel_webhook_123",
				status: "active",
				plan: "starter",
				cancelAtPeriodEnd: false,
			},
		});

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockCancelEvent),
			},
		);

		const response = await auth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was updated with cancellation info
		const updatedSubscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "id", value: subId }],
		});

		expect(updatedSubscription?.cancelAtPeriodEnd).toBe(true);
		expect(updatedSubscription?.cancelAt).toBeDefined();
		expect(updatedSubscription?.canceledAt).toBeDefined();

		// Verify onSubscriptionCancel callback was called
		expect(onSubscriptionCancel).toHaveBeenCalledWith(
			expect.objectContaining({
				subscription: expect.objectContaining({
					referenceId: orgId,
				}),
				cancellationDetails: expect.objectContaining({
					reason: "cancellation_requested",
				}),
			}),
		);
	});

	test("should handle customer.subscription.deleted webhook for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const onSubscriptionDeleted = vi.fn();

		const now = Math.floor(Date.now() / 1000);
		const mockDeleteEvent = createSubscriptionEvent(
			"customer.subscription.deleted",
			{
				id: "sub_org_delete_123",
				customer: "cus_org_delete_123",
				status: "canceled",
				canceled_at: now,
				ended_at: now,
			},
		);

		const stripeForOrgDeleteWebhook = {
			...stripeMock,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockDeleteEvent),
			},
		};

		const testOrgDeleteWebhookOptions: StripeOptions = {
			...orgStripeOptions,
			stripeClient: stripeForOrgDeleteWebhook as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...orgStripeOptions.subscription,
				onSubscriptionDeleted,
			},
		};

		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(testOrgDeleteWebhookOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Sign up and sign in
		await client.signUp.email(
			{ ...testUser, email: "org-delete-webhook-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-delete-webhook-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization via client
		const org = await client.organization.create({
			name: "Delete Webhook Test Org",
			slug: "delete-webhook-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_delete_123" },
			where: [{ field: "id", value: orgId }],
		});

		// Create subscription
		const { id: subId } = await ctx.adapter.create({
			model: "subscription",
			data: {
				referenceId: orgId,
				stripeCustomerId: "cus_org_delete_123",
				stripeSubscriptionId: "sub_org_delete_123",
				status: "active",
				plan: "starter",
			},
		});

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

		const response = await auth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was marked as canceled
		const deletedSubscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "id", value: subId }],
		});

		expect(deletedSubscription?.status).toBe("canceled");
		expect(deletedSubscription?.canceledAt).toBeDefined();
		expect(deletedSubscription?.endedAt).toBeDefined();

		// Verify callback was called
		expect(onSubscriptionDeleted).toHaveBeenCalledWith(
			expect.objectContaining({
				subscription: expect.objectContaining({
					referenceId: orgId,
				}),
				stripeSubscription: expect.objectContaining({
					id: "sub_org_delete_123",
				}),
			}),
		);
	});

	test("should return ORGANIZATION_NOT_FOUND when upgrading for non-existent organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(orgStripeOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);

		await client.signUp.email(
			{ ...testUser, email: "org-not-found-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-not-found-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Try to upgrade subscription for non-existent organization
		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: "non_existent_org_id",
			fetchOptions: { headers },
		});

		expect(res.error?.code).toBe("ORGANIZATION_NOT_FOUND");
	});

	test("should return error when Stripe customer creation fails for organization", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const mockStripeOrgFail = {
			...stripeMock,
			customers: {
				...stripeMock.customers,
				create: vi.fn().mockRejectedValue(new Error("Stripe API error")),
			},
		};

		const stripeOptionsWithFailingStripe: StripeOptions = {
			...orgStripeOptions,
			stripeClient: mockStripeOrgFail as unknown as Stripe,
		};

		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(stripeOptionsWithFailingStripe)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);

		await client.signUp.email(
			{ ...testUser, email: "stripe-fail-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "stripe-fail-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization without stripeCustomerId
		const org = await client.organization.create({
			name: "Stripe Fail Test Org",
			slug: "stripe-fail-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		expect(res.error?.code).toBe("UNABLE_TO_CREATE_CUSTOMER");
	});

	test("should return error when getCustomerCreateParams callback throws", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const stripeOptionsWithThrowingCallback: StripeOptions = {
			...orgStripeOptions,
			organization: {
				...orgStripeOptions.organization,
				getCustomerCreateParams: async () => {
					throw new Error("Callback error");
				},
			},
		};

		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(stripeOptionsWithThrowingCallback)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		await client.signUp.email(
			{ ...testUser, email: "callback-throw-test@email.com" },
			{ throw: true },
		);

		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "callback-throw-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization without stripeCustomerId
		const org = await client.organization.create({
			name: "Callback Throw Test Org",
			slug: "callback-throw-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers },
		});

		expect(res.error?.code).toBe("UNABLE_TO_CREATE_CUSTOMER");
	});

	test("should call onSubscriptionCreated callback for organization subscription from dashboard", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const onSubscriptionCreated = vi.fn();

		const mockCreateEvent = createSubscriptionEvent(
			"customer.subscription.created",
			{
				id: "sub_org_created_callback_123",
				customer: "cus_org_created_callback_123",
				items: {
					object: "list",
					data: [
						createSubscriptionItem({
							price: createPrice({
								id: TEST_PRICES.starter,
								lookup_key: null,
							}),
							quantity: 5,
						}),
					],
					has_more: false,
					url: "/v1/subscription_items",
				},
			},
		);

		const stripeForCreatedCallback = {
			...stripeMock,
			webhooks: {
				constructEventAsync: vi.fn().mockResolvedValue(mockCreateEvent),
			},
		};

		const testCreatedCallbackOptions: StripeOptions = {
			...orgStripeOptions,
			stripeClient: stripeForCreatedCallback as unknown as Stripe,
			stripeWebhookSecret: "test_secret",
			subscription: {
				...orgStripeOptions.subscription,
				onSubscriptionCreated,
			},
		};

		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(testCreatedCallbackOptions)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// Sign up and sign in
		await client.signUp.email(
			{ ...testUser, email: "org-created-callback-test@email.com" },
			{ throw: true },
		);
		const headers = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "org-created-callback-test@email.com" },
			{
				throw: true,
				onSuccess: sessionSetter(headers),
			},
		);

		// Create organization with stripeCustomerId
		const org = await client.organization.create({
			name: "Created Callback Test Org",
			slug: "created-callback-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;

		// Update org with stripeCustomerId
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_created_callback_123" },
			where: [{ field: "id", value: orgId }],
		});

		const mockRequest = new Request(
			"http://localhost:3000/api/auth/stripe/webhook",
			{
				method: "POST",
				headers: {
					"stripe-signature": "test_signature",
				},
				body: JSON.stringify(mockCreateEvent),
			},
		);

		const response = await auth.handler(mockRequest);
		expect(response.status).toBe(200);

		// Verify subscription was created
		const subscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [
				{
					field: "stripeSubscriptionId",
					value: "sub_org_created_callback_123",
				},
			],
		});

		expect(subscription).toBeDefined();
		expect(subscription?.referenceId).toBe(orgId);

		// Verify callback was called
		expect(onSubscriptionCreated).toHaveBeenCalledWith(
			expect.objectContaining({
				subscription: expect.objectContaining({
					referenceId: orgId,
					plan: "starter",
				}),
				stripeSubscription: expect.objectContaining({
					id: "sub_org_created_callback_123",
				}),
				plan: expect.objectContaining({
					name: "starter",
				}),
			}),
		);
	});

	test("should not match user customer with organizationId in metadata during org customer lookup", async ({
		stripeMock,
	}) => {
		const orgStripeOptions = buildOrgStripeOptions(stripeMock);
		const userCustomerId = "cus_user_with_org_metadata";
		const orgCustomerId = "cus_org_new";

		const mockStripeCustomerType = {
			prices: {
				list: vi.fn().mockResolvedValue({ data: [{ id: "price_lookup_123" }] }),
			},
			customers: {
				create: vi.fn().mockResolvedValue({
					id: orgCustomerId,
					metadata: { customerType: "organization" },
				}),
				list: vi.fn().mockResolvedValue({ data: [] }),
				// First call (user upgrade): no existing customer
				// Second call (org upgrade): returns user customer only if query
				// lacks customerType filter — verifies the fix actually matters
				search: vi.fn().mockResolvedValueOnce({ data: [] }),
				retrieve: vi.fn(),
				update: vi.fn(),
			},
			checkout: {
				sessions: {
					create: vi.fn().mockResolvedValue({
						url: "https://checkout.stripe.com/mock",
						id: "cs_mock123",
					}),
				},
			},
			billingPortal: {
				sessions: {
					create: vi
						.fn()
						.mockResolvedValue({ url: "https://billing.stripe.com/mock" }),
				},
			},
			subscriptions: {
				retrieve: vi.fn(),
				list: vi.fn().mockResolvedValue({ data: [] }),
				update: vi.fn(),
			},
			webhooks: { constructEventAsync: vi.fn() },
		};

		const stripeOptionsCustomerType: StripeOptions = {
			...orgStripeOptions,
			stripeClient: mockStripeCustomerType as unknown as Stripe,
		};

		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(stripeOptionsCustomerType)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		const ctx = await auth.$context;

		// User A signs up
		await client.signUp.email(
			{ ...testUser, email: "user-a@email.com" },
			{ throw: true },
		);
		const userAHeaders = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "user-a@email.com" },
			{ throw: true, onSuccess: sessionSetter(userAHeaders) },
		);

		// User B signs up and creates an organization
		await client.signUp.email(
			{ ...testUser, email: "user-b@email.com" },
			{ throw: true },
		);
		const userBHeaders = new Headers();
		await client.signIn.email(
			{ ...testUser, email: "user-b@email.com" },
			{ throw: true, onSuccess: sessionSetter(userBHeaders) },
		);

		const org = await client.organization.create({
			name: "Test Org",
			slug: "customer-type-filter-org",
			fetchOptions: { headers: userBHeaders },
		});
		const orgId = org.data?.id as string;

		// User A upgrades with metadata containing the org's ID
		mockStripeCustomerType.customers.create.mockResolvedValueOnce({
			id: userCustomerId,
			metadata: {
				userId: "user-a",
				customerType: "user",
				organizationId: orgId,
			},
		});

		await client.subscription.upgrade({
			plan: "starter",
			metadata: { organizationId: orgId },
			fetchOptions: { headers: userAHeaders },
		});

		// Organization upgrades
		mockStripeCustomerType.customers.search.mockImplementationOnce(
			(params: { query?: string }) => {
				const query = params?.query ?? "";
				if (query.includes(orgId) && !query.includes("customerType")) {
					// Without the fix: user customer would be returned
					return Promise.resolve({
						data: [
							{
								id: userCustomerId,
								metadata: {
									userId: "user-a",
									customerType: "user",
									organizationId: orgId,
								},
							},
						],
					});
				}
				// With the fix: customerType filter excludes user customer
				return Promise.resolve({ data: [] });
			},
		);

		mockStripeCustomerType.customers.create.mockResolvedValueOnce({
			id: orgCustomerId,
			metadata: { organizationId: orgId, customerType: "organization" },
		});

		await client.subscription.upgrade({
			plan: "starter",
			customerType: "organization",
			referenceId: orgId,
			fetchOptions: { headers: userBHeaders },
		});

		// Organization should have its own customer, not User A's
		const updatedOrg = await ctx.adapter.findOne<{
			id: string;
			stripeCustomerId?: string;
		}>({
			model: "organization",
			where: [{ field: "id", value: orgId }],
		});
		expect(updatedOrg?.stripeCustomerId).toBe(orgCustomerId);

		// Find the org lookup search call and verify the full query
		const orgSearchCall =
			mockStripeCustomerType.customers.search.mock.calls.find(
				([arg]) =>
					typeof arg?.query === "string" &&
					arg.query.includes(orgId) &&
					arg.query.includes("organizationId"),
			);
		expect(orgSearchCall?.[0]?.query).toContain(
			`metadata["organizationId"]:"${orgId}" AND metadata["customerType"]:"organization"`,
		);
	});
});

const testHooks = baseTest.extend<{
	stripeMock: ReturnType<typeof createStripeMock>;
}>({
	stripeMock: async ({}, use) => {
		await use(
			createStripeMock({
				customerId: "cus_org_hooks_123",
				checkoutSessionId: "cs_mock123",
			}),
		);
	},
});

const buildHooksStripeOptions = (mock: StripeMock) =>
	({
		stripeClient: mock as unknown as Stripe,
		stripeWebhookSecret: TEST_WEBHOOK_SECRET,
		createCustomerOnSignUp: false,
		organization: { enabled: true as const },
		subscription: {
			enabled: true as const,
			plans: [{ priceId: "price_starter_123", name: "starter" }],
			authorizeReference: async () => true,
		},
	}) satisfies StripeOptions;

describe("stripe - organizationHooks integration", () => {
	testHooks(
		"should sync organization name to Stripe customer on update",
		async ({ stripeMock }) => {
			const hooksStripeOptions = buildHooksStripeOptions(stripeMock);
			const { client, sessionSetter, auth } = await getTestInstance(
				{
					plugins: [organization(), stripe(hooksStripeOptions)],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							organizationClient(),
							stripeClient({ subscription: true }),
						],
					},
				},
			);

			// Sign up and sign in
			await client.signUp.email({
				email: "org-hook-test@example.com",
				password: "password123",
				name: "Org Hook Test User",
			});
			const headers = new Headers();
			await client.signIn.email(
				{
					email: "org-hook-test@example.com",
					password: "password123",
				},
				{
					onSuccess: sessionSetter(headers),
				},
			);

			// Create organization via client
			const org = await client.organization.create({
				name: "Old Org Name",
				slug: "sync-test-org",
				fetchOptions: { headers },
			});
			const orgId = org.data?.id as string;
			expect(orgId).toBeDefined();

			// Set stripeCustomerId on organization
			const ctx = await auth.$context;
			await ctx.adapter.update({
				model: "organization",
				update: { stripeCustomerId: "cus_sync_test_123" },
				where: [{ field: "id", value: orgId }],
			});

			// Mock Stripe customer retrieve to return old name
			stripeMock.customers.retrieve.mockResolvedValueOnce({
				id: "cus_sync_test_123",
				name: "Old Org Name",
				deleted: false,
			});

			// Update organization name
			const updateResult = await client.organization.update({
				organizationId: orgId,
				data: { name: "New Org Name" },
				fetchOptions: { headers },
			});
			expect(updateResult.error).toBeNull();

			// Verify Stripe customer was updated with new name
			expect(stripeMock.customers.update).toHaveBeenCalledWith(
				"cus_sync_test_123",
				expect.objectContaining({ name: "New Org Name" }),
			);
		},
	);

	testHooks(
		"should block organization deletion when active subscription exists",
		async ({ stripeMock }) => {
			const hooksStripeOptions = buildHooksStripeOptions(stripeMock);
			const { client, sessionSetter, auth } = await getTestInstance(
				{
					plugins: [organization(), stripe(hooksStripeOptions)],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							organizationClient(),
							stripeClient({ subscription: true }),
						],
					},
				},
			);

			// Sign up and sign in
			await client.signUp.email({
				email: "org-block-test@example.com",
				password: "password123",
				name: "Block Test User",
			});
			const headers = new Headers();
			await client.signIn.email(
				{
					email: "org-block-test@example.com",
					password: "password123",
				},
				{
					onSuccess: sessionSetter(headers),
				},
			);

			// Create organization via client
			const org = await client.organization.create({
				name: "Delete Block Test Org",
				slug: "delete-block-test-org",
				fetchOptions: { headers },
			});
			const orgId = org.data?.id as string;

			// Update org with stripeCustomerId via adapter
			const ctx = await auth.$context;
			await ctx.adapter.update({
				model: "organization",
				update: { stripeCustomerId: "cus_delete_block_123" },
				where: [{ field: "id", value: orgId }],
			});

			// Create active subscription for the org in DB
			await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: orgId,
					stripeCustomerId: "cus_delete_block_123",
					stripeSubscriptionId: "sub_active_123",
					status: "active",
					plan: "starter",
				},
			});

			// Mock Stripe API to return an active subscription
			stripeMock.subscriptions.list.mockReturnValueOnce(
				asyncList([
					{
						id: "sub_active_123",
						status: "active",
						customer: "cus_delete_block_123",
					},
				]) as any,
			);

			// Attempt to delete the organization
			const deleteResult = await client.organization.delete({
				organizationId: orgId,
				fetchOptions: { headers },
			});

			// Verify deletion was blocked with expected error
			expect(deleteResult.error).toBeDefined();
			expect(deleteResult.error?.code).toBe(
				"ORGANIZATION_HAS_ACTIVE_SUBSCRIPTION",
			);

			// Verify organization still exists
			const orgAfterDelete = await ctx.adapter.findOne({
				model: "organization",
				where: [{ field: "id", value: orgId }],
			});
			expect(orgAfterDelete).not.toBeNull();
		},
	);

	testHooks(
		"should allow organization deletion when no active subscription",
		async ({ stripeMock }) => {
			const hooksStripeOptions = buildHooksStripeOptions(stripeMock);
			const { client, sessionSetter, auth } = await getTestInstance(
				{
					plugins: [organization(), stripe(hooksStripeOptions)],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							organizationClient(),
							stripeClient({ subscription: true }),
						],
					},
				},
			);

			// Sign up and sign in
			await client.signUp.email({
				email: "org-allow-test@example.com",
				password: "password123",
				name: "Allow Test User",
			});
			const headers = new Headers();
			await client.signIn.email(
				{
					email: "org-allow-test@example.com",
					password: "password123",
				},
				{
					onSuccess: sessionSetter(headers),
				},
			);

			// Create organization via client
			const org = await client.organization.create({
				name: "Delete Allow Test Org",
				slug: "delete-allow-test-org",
				fetchOptions: { headers },
			});
			const orgId = org.data?.id as string;

			// Update org with stripeCustomerId via adapter
			const ctx = await auth.$context;
			await ctx.adapter.update({
				model: "organization",
				update: { stripeCustomerId: "cus_delete_allow_123" },
				where: [{ field: "id", value: orgId }],
			});

			// Create canceled subscription for the org
			await ctx.adapter.create({
				model: "subscription",
				data: {
					referenceId: orgId,
					stripeCustomerId: "cus_delete_allow_123",
					stripeSubscriptionId: "sub_canceled_123",
					status: "canceled",
					plan: "starter",
				},
			});

			// Verify the subscription is canceled in DB
			const subscription = await ctx.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "referenceId", value: orgId }],
			});
			expect(subscription).toBeDefined();
			expect(subscription?.status).toBe("canceled");

			// Mock Stripe API to return only canceled subscriptions
			stripeMock.subscriptions.list.mockReturnValueOnce(
				asyncList([
					{
						id: "sub_canceled_123",
						status: "canceled",
						customer: "cus_delete_allow_123",
					},
				]) as any,
			);

			// Actually delete the organization and verify it succeeds
			const deleteResult = await client.organization.delete({
				organizationId: orgId,
				fetchOptions: { headers },
			});
			expect(deleteResult.error).toBeNull();

			// Verify organization is deleted
			const deletedOrg = await ctx.adapter.findOne({
				model: "organization",
				where: [{ field: "id", value: orgId }],
			});
			expect(deletedOrg).toBeNull();
		},
	);

	testHooks(
		"should block organization deletion when an active subscription is on a later page",
		async ({ stripeMock }) => {
			const hooksStripeOptions = buildHooksStripeOptions(stripeMock);
			const { client, sessionSetter, auth } = await getTestInstance(
				{
					plugins: [organization(), stripe(hooksStripeOptions)],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							organizationClient(),
							stripeClient({ subscription: true }),
						],
					},
				},
			);

			await client.signUp.email({
				email: "org-paged-test@example.com",
				password: "password123",
				name: "Paged Test User",
			});
			const headers = new Headers();
			await client.signIn.email(
				{ email: "org-paged-test@example.com", password: "password123" },
				{ onSuccess: sessionSetter(headers) },
			);

			const org = await client.organization.create({
				name: "Paged Delete Org",
				slug: "paged-delete-org",
				fetchOptions: { headers },
			});
			const orgId = org.data?.id as string;

			const ctx = await auth.$context;
			await ctx.adapter.update({
				model: "organization",
				update: { stripeCustomerId: "cus_paged_123" },
				where: [{ field: "id", value: orgId }],
			});

			// The active subscription only shows up past the first page of 100.
			stripeMock.subscriptions.list.mockReturnValueOnce(
				asyncList([
					...Array.from({ length: 100 }, (_, i) => ({
						id: `sub_canceled_${i}`,
						status: "canceled",
					})),
					{ id: "sub_active_late", status: "active" },
				]) as any,
			);

			const deleteResult = await client.organization.delete({
				organizationId: orgId,
				fetchOptions: { headers },
			});

			expect(deleteResult.error?.code).toBe(
				"ORGANIZATION_HAS_ACTIVE_SUBSCRIPTION",
			);
			const orgAfterDelete = await ctx.adapter.findOne({
				model: "organization",
				where: [{ field: "id", value: orgId }],
			});
			expect(orgAfterDelete).not.toBeNull();
		},
	);
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13051
 */
describe("stripe - organization-only customers", () => {
	const testUser = {
		email: "org-only@email.com",
		password: "password",
		name: "Org Only User",
	};

	const buildOrgOnlyOptions = (mock: StripeMock) => {
		const base = buildOrgStripeOptions(mock);
		return {
			...base,
			organization: { enabled: true as const, only: true },
		} satisfies StripeOptions;
	};

	async function setup(options: StripeOptions) {
		const { client, auth, sessionSetter } = await getTestInstance(
			{
				plugins: [organization(), stripe(options)],
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [organizationClient(), stripeClient({ subscription: true })],
				},
			},
		);
		await client.signUp.email(testUser, { throw: true });
		const headers = new Headers();
		await client.signIn.email(testUser, {
			throw: true,
			onSuccess: sessionSetter(headers),
		});
		const org = await client.organization.create({
			name: "Org Only",
			slug: "org-only",
			fetchOptions: { headers },
		});
		const orgId = org.data?.id as string;
		return { client, auth, headers, orgId };
	}

	test("should not add stripeCustomerId to the user table", async ({
		stripeMock,
	}) => {
		const plugin = stripe(buildOrgOnlyOptions(stripeMock));
		expect(plugin.schema).not.toHaveProperty("user");
		expect(plugin.schema).toHaveProperty("organization");
		expect(plugin.schema).toHaveProperty("subscription");

		const mixed = stripe(buildOrgStripeOptions(stripeMock));
		expect(mixed.schema).toHaveProperty("user");
	});

	test("should record a dashboard-created organization subscription without querying users", async ({
		stripeMock,
	}) => {
		const mockEvent = createSubscriptionEvent("customer.subscription.created", {
			id: "sub_org_only_123",
			customer: "cus_org_only_123",
			items: {
				object: "list",
				data: [
					createSubscriptionItem({
						price: createPrice({ id: TEST_PRICES.starter, lookup_key: null }),
					}),
				],
				has_more: false,
				url: "/v1/subscription_items",
			},
		});
		const options: StripeOptions = {
			...buildOrgOnlyOptions(stripeMock),
			stripeClient: {
				...stripeMock,
				webhooks: {
					constructEventAsync: vi.fn().mockResolvedValue(mockEvent),
				},
			} as unknown as Stripe,
		};
		const { auth, orgId } = await setup(options);
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org_only_123" },
			where: [{ field: "id", value: orgId }],
		});
		const findMany = vi.spyOn(ctx.adapter, "findMany");

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/stripe/webhook", {
				method: "POST",
				headers: { "stripe-signature": "test_signature" },
				body: JSON.stringify(mockEvent),
			}),
		);
		expect(response.status).toBe(200);
		const queriedModels = findMany.mock.calls.map(([query]) => query.model);
		expect(queriedModels).toContain("organization");
		expect(queriedModels).not.toContain("user");

		const subscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_org_only_123" }],
		});
		expect(subscription?.referenceId).toBe(orgId);
		expect(subscription?.plan).toBe("starter");
	});

	test("should default subscription endpoints to the active organization", async ({
		stripeMock,
	}) => {
		const { client, headers, orgId } = await setup(
			buildOrgOnlyOptions(stripeMock),
		);

		const res = await client.subscription.upgrade({
			plan: "starter",
			fetchOptions: { headers },
		});
		expect(res.error).toBeNull();
		expect(stripeMock.customers.create).toHaveBeenCalledWith(
			expect.objectContaining({
				metadata: expect.objectContaining({
					organizationId: orgId,
					customerType: "organization",
				}),
			}),
		);
	});

	test("should refuse user subscriptions", async ({ stripeMock }) => {
		const { client, headers } = await setup(buildOrgOnlyOptions(stripeMock));

		const res = await client.subscription.upgrade({
			plan: "starter",
			customerType: "user",
			fetchOptions: { headers },
		});
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("USER_SUBSCRIPTION_NOT_ENABLED");
		expect(stripeMock.customers.create).not.toHaveBeenCalled();
	});

	test("should not create a user customer on sign-up", async ({
		stripeMock,
	}) => {
		const { auth } = await setup({
			...buildOrgOnlyOptions(stripeMock),
			createCustomerOnSignUp: true,
		});
		const ctx = await auth.$context;
		const user = await ctx.adapter.findOne<{ id: string }>({
			model: "user",
			where: [{ field: "email", value: testUser.email }],
		});
		expect(user?.id).toBeDefined();
		expect(stripeMock.customers.create).not.toHaveBeenCalled();
	});
});
