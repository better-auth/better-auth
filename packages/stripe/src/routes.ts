import { createAuthEndpoint, HIDE_METADATA } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import type { GenericEndpointContext, User } from "better-auth";
import { getSessionFromCtx, originCheck } from "better-auth/api";
import type { Organization } from "better-auth/plugins/organization";
import { defu } from "defu";
import type Stripe from "stripe";
import type { Stripe as StripeType } from "stripe";
import * as z from "zod";
import { STRIPE_ERROR_CODES } from "./error-codes";
import {
	onCheckoutSessionAsyncPaymentFailed,
	onCheckoutSessionCompleted,
	onSubscriptionCreated,
	onSubscriptionDeleted,
	onSubscriptionUpdated,
} from "./hooks";
import { customerMetadata, subscriptionMetadata } from "./metadata";
import { referenceMiddleware, stripeSessionMiddleware } from "./middleware";
import type {
	CheckoutSessionLocale,
	StripeOptions,
	Subscription,
	SubscriptionOptions,
	WithStripeCustomerId,
} from "./types";
import {
	activeOrTrialingStatusWhere,
	escapeStripeSearchValue,
	findActiveOrTrialingSubscription,
	getPlanByName,
	getPlans,
	getStripeId,
	hasReferenceEverTrialed,
	isActiveOrTrialing,
	isPendingCancel,
	isTerminalSubscriptionStatus,
	resolvePlanItem,
	resolveQuantity,
} from "./utils";

/**
 * Resolves a Stripe price object, either from a lookup key or by retrieving
 * by ID. Used to inspect `recurring.usage_type` for metered billing.
 * @internal
 */
async function resolveStripePrice(
	stripeClient: Stripe,
	priceId: string | undefined,
	lookupKey: string | undefined,
): Promise<Stripe.Price | undefined> {
	try {
		if (lookupKey) {
			const prices = await stripeClient.prices.list({
				lookup_keys: [lookupKey],
				active: true,
				limit: 1,
			});
			const priceData = prices.data[0];
			if (priceData) return priceData;
		}
		if (priceId) {
			return await stripeClient.prices.retrieve(priceId);
		}
	} catch {
		// If price retrieval fails, default to licensed behavior (include quantity)
	}
	return undefined;
}

/**
 * Checks if a Stripe price uses metered (usage-based) billing.
 * @internal
 */
function isMeteredPrice(price: Stripe.Price | undefined): boolean {
	return price?.recurring?.usage_type === "metered";
}

/**
 * Converts a relative URL to an absolute URL using baseURL.
 * @internal
 */
function getUrl(ctx: GenericEndpointContext, url: string) {
	if (/^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(url)) {
		return url;
	}
	return `${ctx.context.options.baseURL}${
		url.startsWith("/") ? url : `/${url}`
	}`;
}

/**
 * Retrieve the subscription a row points to, or `null` if it no longer exists
 * (`resource_missing`) so callers can treat the row as stale.
 * @internal
 */
async function retrieveStripeSubscription(
	client: Stripe,
	ctx: GenericEndpointContext,
	stripeSubscriptionId: string,
): Promise<Stripe.Subscription | null> {
	return await client.subscriptions
		.retrieve(stripeSubscriptionId)
		.catch((e) => {
			/**
			 * @see https://docs.stripe.com/error-codes
			 */
			if (e?.code === "resource_missing") {
				return null;
			}
			throw ctx.error("BAD_REQUEST", {
				code: e.code,
				message: e.message,
			});
		});
}

const upgradeSubscriptionBodySchema = z.object({
	/**
	 * The name of the plan to subscribe
	 */
	plan: z.string().meta({
		description: 'The name of the plan to upgrade to. Eg: "pro"',
	}),
	/**
	 * If annual plan should be applied.
	 */
	annual: z
		.boolean()
		.meta({
			description: "Whether to upgrade to an annual plan. Eg: true",
		})
		.optional(),
	/**
	 * Reference ID for the subscription based on customerType:
	 * - `user`: defaults to `user.id`
	 * - `organization`: defaults to `session.activeOrganizationId`
	 */
	referenceId: z
		.string()
		.meta({
			description: 'Reference ID for the subscription. Eg: "org_123"',
		})
		.optional(),
	/**
	 * The Stripe subscription ID to upgrade.
	 * If provided and not found, it'll throw an error.
	 */
	subscriptionId: z
		.string()
		.meta({
			description:
				'The Stripe subscription ID to upgrade. Eg: "sub_1ABC2DEF3GHI4JKL"',
		})
		.optional(),
	/**
	 * Customer type for the subscription.
	 * - `user`: User owns the subscription (default)
	 * - `organization`: Organization owns the subscription (requires referenceId)
	 */
	customerType: z
		.enum(["user", "organization"])
		.meta({
			description:
				'Customer type for the subscription. Eg: "user" or "organization"',
		})
		.optional(),
	/**
	 * Additional metadata to store with the subscription.
	 */
	metadata: z.record(z.string(), z.any()).optional(),
	/**
	 * Number of seats for subscriptions.
	 */
	seats: z
		.number()
		.meta({
			description: "Number of seats to upgrade to (if applicable). Eg: 1",
		})
		.optional(),
	/**
	 * The IETF language tag of the locale Checkout is displayed in.
	 * If not provided or set to `auto`, the browser's locale is used.
	 */
	locale: z
		.custom<CheckoutSessionLocale>((localization) => {
			return typeof localization === "string";
		})
		.meta({
			description:
				"The locale to display Checkout in. Eg: 'en', 'ko'. If not provided or set to `auto`, the browser's locale is used.",
		})
		.optional(),
	/**
	 * The URL to which Stripe should send customers when payment or setup is complete.
	 */
	successUrl: z
		.string()
		.meta({
			description:
				'Callback URL to redirect back after successful subscription. Eg: "https://example.com/success"',
		})
		.default("/"),
	/**
	 * If set, checkout shows a back button and customers will be directed here if they cancel payment.
	 */
	cancelUrl: z
		.string()
		.meta({
			description:
				'If set, checkout shows a back button and customers will be directed here if they cancel payment. Eg: "https://example.com/pricing"',
		})
		.default("/"),
	/**
	 * The URL to return to from the Billing Portal (used when upgrading existing subscriptions)
	 */
	returnUrl: z
		.string()
		.meta({
			description:
				'URL to take customers to when they click on the billing portal’s link to return to your website. Eg: "https://example.com/dashboard"',
		})
		.optional(),
	/**
	 * Schedule the plan change at the end of the current billing period instead of applying immediately.
	 */
	scheduleAtPeriodEnd: z
		.boolean()
		.meta({
			description:
				"Schedule the plan change at the end of the current billing period instead of applying immediately.",
		})
		.default(false),
	/**
	 * Disable Redirect
	 */
	disableRedirect: z
		.boolean()
		.meta({
			description: "Disable redirect after successful subscription. Eg: true",
		})
		.default(false),
});

/**
 * ### Endpoint
 *
 * POST `/subscription/upgrade`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.upgradeSubscription`
 *
 * **client:**
 * `authClient.subscription.upgrade`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/stripe#api-method-subscription-upgrade)
 */
export const upgradeSubscription = (options: StripeOptions) => {
	const client = options.stripeClient;
	const subscriptionOptions = options.subscription as SubscriptionOptions;

	return createAuthEndpoint(
		"/subscription/upgrade",
		{
			method: "POST",
			body: upgradeSubscriptionBodySchema,
			metadata: {
				openapi: {
					operationId: "upgradeSubscription",
				},
			},
			use: [
				stripeSessionMiddleware,
				referenceMiddleware(options, "upgrade-subscription"),
				originCheck((c) => {
					return [
						c.body.successUrl as string,
						c.body.cancelUrl as string,
						c.body.returnUrl as string,
					];
				}),
			],
		},
		async (ctx) => {
			const { user, session } = ctx.context.session;
			const customerType = ctx.context.customerType;
			const referenceId = ctx.context.referenceId;

			if (!user.emailVerified && subscriptionOptions.requireEmailVerification) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED,
				);
			}

			const plan = await getPlanByName(options, ctx.body.plan);
			if (!plan) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_PLAN_NOT_FOUND,
				);
			}

			// If subscriptionId is provided, find that specific subscription.
			// Otherwise, active subscription will be resolved by referenceId later.
			const subscriptionToUpdate = ctx.body.subscriptionId
				? await ctx.context.adapter.findOne<Subscription>({
						model: "subscription",
						where: [
							{
								field: "stripeSubscriptionId",
								value: ctx.body.subscriptionId,
							},
						],
					})
				: null;
			if (ctx.body.subscriptionId && !subscriptionToUpdate) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			if (
				ctx.body.subscriptionId &&
				subscriptionToUpdate &&
				subscriptionToUpdate.referenceId !== referenceId
			) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}

			// Determine customer id
			let customerId: string | undefined;
			if (customerType === "organization") {
				// Organization subscription - get customer ID from organization
				customerId = subscriptionToUpdate?.stripeCustomerId;
				if (!customerId) {
					const org = await ctx.context.adapter.findOne<
						Organization & WithStripeCustomerId
					>({
						model: "organization",
						where: [
							{
								field: "id",
								value: referenceId,
							},
						],
					});
					if (!org) {
						throw APIError.from(
							"BAD_REQUEST",
							STRIPE_ERROR_CODES.ORGANIZATION_NOT_FOUND,
						);
					}
					customerId = org.stripeCustomerId;

					// If org doesn't have a customer ID, create one
					if (!customerId) {
						try {
							// Find existing organization customer by organizationId metadata
							let stripeCustomer: Stripe.Customer | undefined;
							try {
								const result = await client.customers.search({
									query: `metadata["${customerMetadata.keys.organizationId}"]:"${org.id}" AND metadata["${customerMetadata.keys.customerType}"]:"organization"`,
									limit: 1,
								});
								stripeCustomer = result.data[0];
							} catch {
								// Search API unavailable in some regions, so fall back to paginated list
								ctx.context.logger.warn(
									"Stripe customers.search failed, falling back to customers.list",
								);
								for await (const customer of client.customers.list({
									limit: 100,
								})) {
									if (
										customer.metadata?.[
											customerMetadata.keys.organizationId
										] === org.id &&
										customer.metadata?.[customerMetadata.keys.customerType] ===
											"organization"
									) {
										stripeCustomer = customer;
										break;
									}
								}
							}

							if (!stripeCustomer) {
								// Get custom params if provided
								let extraCreateParams: Partial<StripeType.CustomerCreateParams> =
									{};
								if (options.organization?.getCustomerCreateParams) {
									extraCreateParams =
										await options.organization.getCustomerCreateParams(
											org,
											ctx,
										);
								}

								// Create Stripe customer for organization
								// Email can be set via getCustomerCreateParams or updated in billing portal
								// Use defu to merge params (first argument takes priority)
								const customerParams = defu(
									{
										name: org.name,
										metadata: customerMetadata.set(
											{
												organizationId: org.id,
												customerType: "organization",
											},
											ctx.body.metadata,
										),
									},
									extraCreateParams,
								);
								stripeCustomer = await client.customers.create(customerParams);

								// Call onCustomerCreate callback only for newly created customers
								await options.organization?.onCustomerCreate?.(
									{
										stripeCustomer,
										organization: {
											...org,
											stripeCustomerId: stripeCustomer.id,
										},
									},
									ctx,
								);
							}

							await ctx.context.adapter.update({
								model: "organization",
								update: {
									stripeCustomerId: stripeCustomer.id,
								},
								where: [
									{
										field: "id",
										value: org.id,
									},
								],
							});

							customerId = stripeCustomer.id;
						} catch (e: any) {
							ctx.context.logger.error(e);
							throw APIError.from(
								"BAD_REQUEST",
								STRIPE_ERROR_CODES.UNABLE_TO_CREATE_CUSTOMER,
							);
						}
					}
				}
			} else {
				// User subscription - get customer ID from user
				customerId =
					subscriptionToUpdate?.stripeCustomerId || user.stripeCustomerId;
				if (!customerId) {
					try {
						// Find existing user Stripe customer by email
						let stripeCustomer: Stripe.Customer | undefined;
						try {
							const result = await client.customers.search({
								query: `email:"${escapeStripeSearchValue(user.email)}" AND -metadata["${customerMetadata.keys.customerType}"]:"organization"`,
								limit: 1,
							});
							stripeCustomer = result.data[0];
						} catch {
							// Search API unavailable in some regions, so fall back to paginated list
							ctx.context.logger.warn(
								"Stripe customers.search failed, falling back to customers.list",
							);
							for await (const customer of client.customers.list({
								email: user.email,
								limit: 100,
							})) {
								if (
									customer.metadata?.[customerMetadata.keys.customerType] !==
									"organization"
								) {
									stripeCustomer = customer;
									break;
								}
							}
						}

						// Reuse a customer matched by email only when the email is
						// verified and it is not already associated with a different
						// user. Otherwise create a new one.
						if (stripeCustomer) {
							const ownerId = customerMetadata.get(
								stripeCustomer.metadata,
							).userId;
							const ownedByOther = !!ownerId && ownerId !== user.id;
							if (ownedByOther || !user.emailVerified) {
								stripeCustomer = undefined;
							}
						}

						let createdNewCustomer = false;
						if (!stripeCustomer) {
							stripeCustomer = await client.customers.create({
								email: user.email,
								name: user.name,
								metadata: customerMetadata.set(
									{
										userId: user.id,
										customerType: "user",
									},
									ctx.body.metadata,
								),
							});
							createdNewCustomer = true;
						}

						// Conditionally link so a concurrent background sign-up customer
						// creation and upgrade do not overwrite each other's customer ID.
						const linked = await ctx.context.adapter.updateMany({
							model: "user",
							where: [
								{
									field: "id",
									value: user.id,
								},
								{
									field: "stripeCustomerId",
									value: null,
								},
							],
							update: {
								stripeCustomerId: stripeCustomer.id,
							},
						});
						if (linked === 0) {
							const latestUser =
								(await ctx.context.internalAdapter.findUserById(user.id)) as
									| (User & WithStripeCustomerId)
									| null;
							if (
								latestUser?.stripeCustomerId &&
								latestUser.stripeCustomerId !== stripeCustomer.id
							) {
								if (createdNewCustomer) {
									await client.customers
										.del?.(stripeCustomer.id)
										.catch(() => {});
								}
								customerId = latestUser.stripeCustomerId;
							} else {
								customerId = stripeCustomer.id;
							}
						} else {
							customerId = stripeCustomer.id;
						}
					} catch (e: any) {
						ctx.context.logger.error(e);
						throw APIError.from(
							"BAD_REQUEST",
							STRIPE_ERROR_CODES.UNABLE_TO_CREATE_CUSTOMER,
						);
					}
				}
			}

			let activeOrTrialingSubscription: Subscription | null | undefined;
			let incompleteSubscription: Subscription | null | undefined;
			if (subscriptionToUpdate) {
				if (isActiveOrTrialing(subscriptionToUpdate)) {
					activeOrTrialingSubscription = subscriptionToUpdate;
				} else if (subscriptionToUpdate.status === "incomplete") {
					incompleteSubscription = subscriptionToUpdate;
				}
			} else {
				activeOrTrialingSubscription = await findActiveOrTrialingSubscription(
					ctx.context.adapter,
					referenceId,
				);
				if (!activeOrTrialingSubscription) {
					incompleteSubscription =
						await ctx.context.adapter.findOne<Subscription>({
							model: "subscription",
							where: [
								{
									field: "referenceId",
									value: referenceId,
								},
								{
									field: "status",
									value: "incomplete",
								},
							],
						});
				}
			}

			const activeSubscriptions = await client.subscriptions
				.list({
					customer: customerId,
				})
				.then((res) => res.data.filter((sub) => isActiveOrTrialing(sub)));

			const activeSubscription = activeSubscriptions.find((sub) => {
				// If we have a specific subscription to update, match by ID
				if (
					subscriptionToUpdate?.stripeSubscriptionId ||
					ctx.body.subscriptionId
				) {
					return (
						sub.id === subscriptionToUpdate?.stripeSubscriptionId ||
						sub.id === ctx.body.subscriptionId
					);
				}
				// Only find subscription for the same referenceId to avoid mixing personal and org subscriptions
				if (activeOrTrialingSubscription?.stripeSubscriptionId) {
					return sub.id === activeOrTrialingSubscription.stripeSubscriptionId;
				}
				return false;
			});

			// Get the current price ID from the active Stripe subscription
			const resolvedPlan = activeSubscription
				? await resolvePlanItem(options, activeSubscription.items.data)
				: undefined;
			const planItem = resolvedPlan?.item;
			const stripeSubscriptionPriceId = planItem?.price.id;

			const priceId = ctx.body.annual
				? plan.annualDiscountPriceId
				: plan.priceId;
			const lookupKey = ctx.body.annual
				? plan.annualDiscountLookupKey
				: plan.lookupKey;
			const resolvedPrice = await resolveStripePrice(
				client,
				priceId,
				lookupKey,
			);

			const priceIdToUse = resolvedPrice?.id ?? priceId;
			if (!priceIdToUse) {
				throw ctx.error("BAD_REQUEST", {
					message: "Price ID not found for the selected plan",
				});
			}

			const isMetered = isMeteredPrice(resolvedPrice);

			// For org subscriptions with seat-based billing, seats are auto-managed.
			// Quantity = memberCount; use Stripe graduated pricing for free tiers.
			const isAutoManagedSeats = !!(
				plan.seatPriceId && customerType === "organization"
			);
			let memberCount = 0;
			if (isAutoManagedSeats) {
				memberCount = await ctx.context.adapter.count({
					model: "member",
					where: [{ field: "organizationId", value: referenceId }],
				});
			}

			const isSamePlan = activeOrTrialingSubscription?.plan === ctx.body.plan;
			const isSameSeats = isAutoManagedSeats
				? true // seats are auto-managed, don't block upgrade
				: activeOrTrialingSubscription?.seats === (ctx.body.seats || 1);
			const isSamePriceId = stripeSubscriptionPriceId === priceIdToUse;
			const isSubscriptionStillValid =
				!activeOrTrialingSubscription?.periodEnd ||
				activeOrTrialingSubscription.periodEnd > new Date();
			const isSeatOnlyPlan =
				isAutoManagedSeats && plan.seatPriceId === plan.priceId;

			const isAlreadySubscribed =
				activeOrTrialingSubscription?.status === "active" &&
				isSamePlan &&
				isSameSeats &&
				isSamePriceId &&
				isSubscriptionStillValid;
			if (isAlreadySubscribed) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.ALREADY_SUBSCRIBED_PLAN,
				);
			}

			if (activeSubscription && customerId) {
				// Find the corresponding database subscription for this Stripe subscription
				let dbSubscription = await ctx.context.adapter.findOne<Subscription>({
					model: "subscription",
					where: [
						{
							field: "stripeSubscriptionId",
							value: activeSubscription.id,
						},
					],
				});

				// If no database record exists for this Stripe subscription, update the existing one
				if (!dbSubscription && activeOrTrialingSubscription) {
					await ctx.context.adapter.update<Subscription>({
						model: "subscription",
						update: {
							stripeSubscriptionId: activeSubscription.id,
							updatedAt: new Date(),
						},
						where: [
							{
								field: "id",
								value: activeOrTrialingSubscription.id,
							},
						],
					});
					dbSubscription = activeOrTrialingSubscription;
				}

				if (!planItem) {
					throw APIError.from(
						"NOT_FOUND",
						STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
					);
				}

				// Release any existing plugin-created subscription schedule.
				// Only check when a schedule is attached to avoid unnecessary API calls.
				if (activeSubscription.schedule) {
					const { data: existingSchedules } =
						await client.subscriptionSchedules.list({
							customer: customerId,
						});
					const existingSchedule = existingSchedules.find(
						(s) =>
							(typeof s.subscription === "string"
								? s.subscription
								: s.subscription?.id) === activeSubscription.id &&
							s.status === "active",
					);
					if (
						existingSchedule &&
						existingSchedule.metadata?.source === "@better-auth/stripe"
					) {
						await client.subscriptionSchedules.release(existingSchedule.id);
						if (dbSubscription) {
							await ctx.context.adapter.update({
								model: "subscription",
								update: {
									stripeScheduleId: null,
									updatedAt: new Date(),
								},
								where: [
									{
										field: "id",
										value: dbSubscription.id,
									},
								],
							});
						}
					}
				}

				const oldPlan = activeOrTrialingSubscription
					? await getPlanByName(options, activeOrTrialingSubscription.plan)
					: undefined;

				// Build a price replacement map:
				// oldPriceId -> { newPrice, quantity? }
				// This covers base plan, seat, and line item (usage) price changes.
				const priceMap = new Map<
					string,
					{ newPrice: string; quantity?: number }
				>();

				if (isAutoManagedSeats && plan.seatPriceId) {
					if (
						oldPlan?.seatPriceId &&
						oldPlan.seatPriceId !== plan.seatPriceId
					) {
						priceMap.set(oldPlan.seatPriceId, {
							newPrice: plan.seatPriceId,
							quantity: memberCount,
						});
					}
				}

				// Multiset diff of line item prices.
				// old -> -1, new -> +1.
				// delta < 0 = remove, delta > 0 = add.
				const lineItemDelta = new Map<string, number>();
				for (const li of oldPlan?.lineItems ?? []) {
					if (typeof li.price === "string")
						lineItemDelta.set(li.price, (lineItemDelta.get(li.price) ?? 0) - 1);
				}
				for (const li of plan.lineItems ?? []) {
					if (typeof li.price === "string")
						lineItemDelta.set(li.price, (lineItemDelta.get(li.price) ?? 0) + 1);
				}
				for (const [price, delta] of lineItemDelta) {
					if (delta === 0) lineItemDelta.delete(price);
				}

				let upgradeUrl: string;
				if (ctx.body.scheduleAtPeriodEnd) {
					// Deferred change:
					// schedule at billing period end via Subscription Schedules
					const schedule = await client.subscriptionSchedules
						.create({
							from_subscription: activeSubscription.id,
						})
						.catch(async (e) => {
							throw ctx.error("BAD_REQUEST", {
								message: e.message,
								code: e.code,
							});
						});

					const currentPhase = schedule.phases[0];
					if (!currentPhase) {
						throw ctx.error("BAD_REQUEST", {
							message: "Subscription schedule has no phases",
						});
					}

					const removeQuota = new Map<string, number>();
					for (const [p, d] of lineItemDelta) {
						if (d < 0) removeQuota.set(p, -d);
					}

					const newPhaseItems: Array<{
						price: string;
						quantity?: number;
					}> = [];
					for (const item of currentPhase.items) {
						const itemPriceId =
							typeof item.price === "string" ? item.price : item.price.id;

						// Remove items the new plan no longer needs
						const quota = removeQuota.get(itemPriceId) ?? 0;
						if (quota > 0) {
							removeQuota.set(itemPriceId, quota - 1);
							continue;
						}

						// priceMap takes priority
						// which handles seat-only plans
						// where base price === seat price
						const replacement = priceMap.get(itemPriceId);
						if (replacement) {
							newPhaseItems.push({
								price: replacement.newPrice,
								quantity: replacement.quantity ?? item.quantity,
							});
							continue;
						}

						// Replace base plan price
						if (itemPriceId === stripeSubscriptionPriceId) {
							newPhaseItems.push({
								price: priceIdToUse,
								...(isMetered
									? {}
									: { quantity: isAutoManagedSeats ? 1 : ctx.body.seats || 1 }),
							});
							continue;
						}

						// Keep as-is
						newPhaseItems.push({
							price: itemPriceId,
							quantity: item.quantity,
						});
						// Consume positive delta to prevent duplicate addition
						const d = lineItemDelta.get(itemPriceId);
						if (d !== undefined && d > 0) {
							if (d === 1) lineItemDelta.delete(itemPriceId);
							else lineItemDelta.set(itemPriceId, d - 1);
						}
					}
					// Add line items the new plan introduces
					for (const [price, delta] of lineItemDelta) {
						for (let i = 0; i < delta; i++) newPhaseItems.push({ price });
					}

					await client.subscriptionSchedules
						.update(schedule.id, {
							metadata: { source: "@better-auth/stripe" },
							end_behavior: "release",
							phases: [
								{
									items: currentPhase.items.map((item) => ({
										price:
											typeof item.price === "string"
												? item.price
												: item.price.id,
										quantity: item.quantity,
									})),
									start_date: currentPhase.start_date,
									end_date: currentPhase.end_date,
								},
								{
									items: newPhaseItems,
									start_date: currentPhase.end_date,
									proration_behavior: "none",
								},
							],
						})
						.catch(async (e) => {
							throw ctx.error("BAD_REQUEST", {
								message: e.message,
								code: e.code,
							});
						});

					// Store schedule ID so clients can detect pending plan changes
					if (dbSubscription) {
						await ctx.context.adapter.update({
							model: "subscription",
							update: {
								stripeScheduleId: schedule.id,
								updatedAt: new Date(),
							},
							where: [
								{
									field: "id",
									value: dbSubscription.id,
								},
							],
						});
					}

					upgradeUrl = getUrl(ctx, ctx.body.returnUrl || "/");
				} else if (priceMap.size > 0 || lineItemDelta.size > 0) {
					// Immediate change with multi-item updates: use direct API.
					// Billing Portal supports only 1 item update at a time,
					// so when multiple prices change between plans we call
					// subscriptions.update directly.
					const removeQuota = new Map<string, number>();
					for (const [p, d] of lineItemDelta) {
						if (d < 0) removeQuota.set(p, -d);
					}

					const itemUpdates: Array<Record<string, unknown>> = [];
					for (const si of activeSubscription.items.data) {
						// Remove items the new plan no longer needs
						const quota = removeQuota.get(si.price.id) ?? 0;
						if (quota > 0) {
							removeQuota.set(si.price.id, quota - 1);
							itemUpdates.push({ id: si.id, deleted: true });
							continue;
						}
						// priceMap takes priority (handles seat-only plans
						// where base price === seat price)
						const replacement = priceMap.get(si.price.id);
						if (replacement) {
							itemUpdates.push({
								id: si.id,
								price: replacement.newPrice,
								quantity: replacement.quantity,
							});
							continue;
						}
						if (si.price.id === stripeSubscriptionPriceId) {
							itemUpdates.push({
								id: si.id,
								price: priceIdToUse,
								...(isMetered
									? {}
									: { quantity: isAutoManagedSeats ? 1 : ctx.body.seats || 1 }),
							});
							continue;
						}
						// Consume positive delta to prevent duplicate addition
						const d = lineItemDelta.get(si.price.id);
						if (d !== undefined && d > 0) {
							if (d === 1) lineItemDelta.delete(si.price.id);
							else lineItemDelta.set(si.price.id, d - 1);
						}
					}
					// Add line items the new plan introduces
					for (const [price, delta] of lineItemDelta) {
						for (let i = 0; i < delta; i++) itemUpdates.push({ price });
					}
					await client.subscriptions
						.update(activeSubscription.id, {
							items: itemUpdates,
							proration_behavior: plan.prorationBehavior ?? "create_prorations",
						})
						.catch(async (e) => {
							throw ctx.error("BAD_REQUEST", {
								message: e.message,
								code: e.code,
							});
						});

					if (dbSubscription) {
						await ctx.context.adapter.update<Subscription>({
							model: "subscription",
							update: {
								plan: plan.name.toLowerCase(),
								seats: memberCount,
								updatedAt: new Date(),
							},
							where: [{ field: "id", value: dbSubscription.id }],
						});
					}

					upgradeUrl = getUrl(ctx, ctx.body.returnUrl || "/");
				} else {
					// Immediate change via Billing Portal
					({ url: upgradeUrl } = await client.billingPortal.sessions
						.create({
							customer: customerId,
							return_url: getUrl(ctx, ctx.body.returnUrl || "/"),
							flow_data: {
								type: "subscription_update_confirm",
								after_completion: {
									type: "redirect",
									redirect: {
										return_url: getUrl(ctx, ctx.body.returnUrl || "/"),
									},
								},
								subscription_update_confirm: {
									subscription: activeSubscription.id,
									items: [
										{
											id: planItem.id,
											price: priceIdToUse,
											...(isAutoManagedSeats || isMetered
												? {}
												: { quantity: ctx.body.seats || 1 }),
										},
									],
								},
							},
						})
						.catch(async (e) => {
							throw ctx.error("BAD_REQUEST", {
								message: e.message,
								code: e.code,
							});
						}));
				}
				return ctx.json({
					url: upgradeUrl,
					redirect: !ctx.body.disableRedirect,
				});
			}

			let subscription: Subscription | undefined =
				activeOrTrialingSubscription || incompleteSubscription || undefined;

			if (incompleteSubscription && !activeOrTrialingSubscription) {
				const updated = await ctx.context.adapter.update<Subscription>({
					model: "subscription",
					update: {
						plan: plan.name.toLowerCase(),
						seats: isAutoManagedSeats ? memberCount : ctx.body.seats || 1,
						updatedAt: new Date(),
					},
					where: [
						{
							field: "id",
							value: incompleteSubscription.id,
						},
					],
				});
				subscription = (updated as Subscription) || incompleteSubscription;
			}

			if (!subscription) {
				subscription = await ctx.context.adapter.create<Subscription>({
					model: "subscription",
					data: {
						plan: plan.name.toLowerCase(),
						stripeCustomerId: customerId,
						status: "incomplete",
						referenceId,
						seats: isAutoManagedSeats ? memberCount : ctx.body.seats || 1,
					},
				});
			}

			if (!subscription) {
				ctx.context.logger.error("Subscription ID not found");
				throw APIError.from(
					"NOT_FOUND",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}

			const params = await subscriptionOptions.getCheckoutSessionParams?.(
				{
					user,
					session,
					plan,
					subscription,
				},
				ctx.request,
				ctx,
			);

			// Check if user has ever had a trial for any plan (not just the same plan)
			// This prevents users from getting multiple trials by switching plans
			const hasEverTrialed = await hasReferenceEverTrialed(
				ctx.context.adapter,
				referenceId,
			);

			const freeTrial =
				!hasEverTrialed && plan.freeTrial
					? { trial_period_days: plan.freeTrial.days }
					: undefined;

			// Strip plugin-owned fields
			const {
				mode: _mode,
				customer: _customer,
				customer_email: _customer_email,
				success_url: _success_url,
				cancel_url: _cancel_url,
				line_items: _line_items,
				client_reference_id: _client_reference_id,
				...additionalParams
			} = params?.params ?? {};

			const checkoutSession = await client.checkout.sessions
				.create(
					{
						...additionalParams,
						mode: "subscription",
						...(customerId
							? {
									customer: customerId,
									customer_email: undefined,
									customer_update:
										additionalParams.customer_update ??
										(customerType !== "user"
											? ({ address: "auto" } as const)
											: ({ name: "auto", address: "auto" } as const)), // The customer name is automatically set only for users
								}
							: {
									customer: undefined,
									customer_email: user.email,
								}),
						locale: ctx.body.locale ?? additionalParams.locale,
						success_url: getUrl(
							ctx,
							`${
								ctx.context.baseURL
							}/subscription/success?callbackURL=${encodeURIComponent(
								ctx.body.successUrl,
								// {CHECKOUT_SESSION_ID} is a string literal; do not change it!
								// the actual Session ID is returned in the query parameter when your customer
								// is redirected to the success page.
							)}&checkoutSessionId={CHECKOUT_SESSION_ID}`,
						),
						cancel_url: getUrl(ctx, ctx.body.cancelUrl),
						line_items: [
							// Base price
							...(!isSeatOnlyPlan
								? [
										{
											price: priceIdToUse,
											...(isMetered
												? {}
												: {
														quantity: isAutoManagedSeats
															? 1
															: ctx.body.seats || 1,
													}),
										},
									]
								: []),
							// Per-seat
							...(isAutoManagedSeats
								? [{ price: plan.seatPriceId, quantity: memberCount }]
								: []),
							// Additional line items (metered prices, add-ons, etc.)
							...(plan.lineItems ?? []),
						],
						client_reference_id: referenceId,
						subscription_data: {
							...freeTrial,
							...additionalParams.subscription_data,
							metadata: subscriptionMetadata.set(
								{
									userId: user.id,
									subscriptionId: subscription.id,
									referenceId,
								},
								ctx.body.metadata,
								additionalParams.subscription_data?.metadata,
							),
						},
						metadata: subscriptionMetadata.set(
							{
								userId: user.id,
								subscriptionId: subscription.id,
								referenceId,
							},
							ctx.body.metadata,
							additionalParams.metadata,
						),
					},
					params?.options,
				)
				.catch(async (e) => {
					throw ctx.error("BAD_REQUEST", {
						message: e.message,
						code: e.code,
					});
				});

			const response: Stripe.Response<Stripe.Checkout.Session> & {
				redirect: boolean;
			} = {
				...checkoutSession,
				redirect: !ctx.body.disableRedirect,
			};
			return ctx.json(response);
		},
	);
};

const cancelSubscriptionBodySchema = z.object({
	referenceId: z
		.string()
		.meta({
			description: "Reference id of the subscription to cancel. Eg: '123'",
		})
		.optional(),
	subscriptionId: z
		.string()
		.meta({
			description:
				"The Stripe subscription ID to cancel. Eg: 'sub_1ABC2DEF3GHI4JKL'",
		})
		.optional(),
	/**
	 * Customer type for the subscription.
	 * - `user`: User owns the subscription (default)
	 * - `organization`: Organization owns the subscription
	 */
	customerType: z
		.enum(["user", "organization"])
		.meta({
			description:
				'Customer type for the subscription. Eg: "user" or "organization"',
		})
		.optional(),
	returnUrl: z.string().meta({
		description:
			'URL to take customers to when they click on the billing portal\'s link to return to your website. Eg: "/account"',
	}),
	/**
	 * Disable Redirect
	 */
	disableRedirect: z
		.boolean()
		.meta({
			description:
				"Disable redirect after successful subscription cancellation. Eg: true",
		})
		.default(false),
});

/**
 * ### Endpoint
 *
 * POST `/subscription/cancel`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.cancelSubscription`
 *
 * **client:**
 * `authClient.subscription.cancel`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/stripe#api-method-subscription-cancel)
 */
export const cancelSubscription = (options: StripeOptions) => {
	const client = options.stripeClient;
	return createAuthEndpoint(
		"/subscription/cancel",
		{
			method: "POST",
			body: cancelSubscriptionBodySchema,
			metadata: {
				openapi: {
					operationId: "cancelSubscription",
				},
			},
			use: [
				stripeSessionMiddleware,
				referenceMiddleware(options, "cancel-subscription"),
				originCheck((ctx) => ctx.body.returnUrl),
			],
		},
		async (ctx) => {
			const referenceId = ctx.context.referenceId;

			let subscription = ctx.body.subscriptionId
				? await ctx.context.adapter.findOne<Subscription>({
						model: "subscription",
						where: [
							{
								field: "stripeSubscriptionId",
								value: ctx.body.subscriptionId,
							},
						],
					})
				: await findActiveOrTrialingSubscription(
						ctx.context.adapter,
						referenceId,
					);
			if (
				ctx.body.subscriptionId &&
				subscription &&
				subscription.referenceId !== referenceId
			) {
				subscription = null;
			}

			if (!subscription || !subscription.stripeCustomerId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			if (!subscription.stripeSubscriptionId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			const activeSubscription = await retrieveStripeSubscription(
				client,
				ctx,
				subscription.stripeSubscriptionId,
			);
			if (!activeSubscription || !isActiveOrTrialing(activeSubscription)) {
				// Stale row: remove only this row, not others sharing the referenceId.
				await ctx.context.adapter.delete({
					model: "subscription",
					where: [
						{
							field: "id",
							value: subscription.id,
						},
					],
				});
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			const { url } = await client.billingPortal.sessions
				.create({
					customer: subscription.stripeCustomerId,
					return_url: getUrl(ctx, ctx.body?.returnUrl || "/"),
					flow_data: {
						type: "subscription_cancel",
						subscription_cancel: {
							subscription: activeSubscription.id,
						},
					},
				})
				.catch(async (e) => {
					if (e.message?.includes("already set to be canceled")) {
						/**
						 * in-case we missed the event from stripe, we sync the actual state
						 * this is a rare case and should not happen
						 */
						if (!isPendingCancel(subscription)) {
							const stripeSub = await client.subscriptions.retrieve(
								activeSubscription.id,
							);
							await ctx.context.adapter.update({
								model: "subscription",
								update: {
									cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
									cancelAt: stripeSub.cancel_at
										? new Date(stripeSub.cancel_at * 1000)
										: null,
									canceledAt: stripeSub.canceled_at
										? new Date(stripeSub.canceled_at * 1000)
										: null,
								},
								where: [
									{
										field: "id",
										value: subscription.id,
									},
								],
							});
						}
					}
					throw ctx.error("BAD_REQUEST", {
						message: e.message,
						code: e.code,
					});
				});
			return ctx.json({
				url,
				redirect: !ctx.body.disableRedirect,
			});
		},
	);
};

const restoreSubscriptionBodySchema = z.object({
	referenceId: z
		.string()
		.meta({
			description: "Reference id of the subscription to restore. Eg: '123'",
		})
		.optional(),
	subscriptionId: z
		.string()
		.meta({
			description:
				"The Stripe subscription ID to restore. Eg: 'sub_1ABC2DEF3GHI4JKL'",
		})
		.optional(),
	/**
	 * Customer type for the subscription.
	 * - `user`: User owns the subscription (default)
	 * - `organization`: Organization owns the subscription
	 */
	customerType: z
		.enum(["user", "organization"])
		.meta({
			description:
				'Customer type for the subscription. Eg: "user" or "organization"',
		})
		.optional(),
});

export const restoreSubscription = (options: StripeOptions) => {
	const client = options.stripeClient;
	return createAuthEndpoint(
		"/subscription/restore",
		{
			method: "POST",
			body: restoreSubscriptionBodySchema,
			metadata: {
				openapi: {
					operationId: "restoreSubscription",
				},
			},
			use: [
				stripeSessionMiddleware,
				referenceMiddleware(options, "restore-subscription"),
			],
		},
		async (ctx) => {
			const referenceId = ctx.context.referenceId;

			let subscription = ctx.body.subscriptionId
				? await ctx.context.adapter.findOne<Subscription>({
						model: "subscription",
						where: [
							{
								field: "stripeSubscriptionId",
								value: ctx.body.subscriptionId,
							},
						],
					})
				: await findActiveOrTrialingSubscription(
						ctx.context.adapter,
						referenceId,
					);
			if (
				ctx.body.subscriptionId &&
				subscription &&
				subscription.referenceId !== referenceId
			) {
				subscription = null;
			}
			if (!subscription || !subscription.stripeCustomerId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			if (!isActiveOrTrialing(subscription)) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_ACTIVE,
				);
			}
			const hasPendingCancel = isPendingCancel(subscription);
			const { stripeScheduleId } = subscription;

			if (!hasPendingCancel && !stripeScheduleId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_PENDING_CHANGE,
				);
			}

			// Pending cancel and pending schedule are mutually exclusive in Stripe.
			if (stripeScheduleId) {
				if (!subscription.stripeSubscriptionId) {
					throw APIError.from(
						"BAD_REQUEST",
						STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
					);
				}

				const schedule = await client.subscriptionSchedules
					.retrieve(stripeScheduleId)
					.catch((e) => {
						throw ctx.error("BAD_REQUEST", {
							message: e.message,
							code: e.code,
						});
					});

				if (schedule.status === "active") {
					await client.subscriptionSchedules
						.release(stripeScheduleId)
						.catch((e) => {
							throw ctx.error("BAD_REQUEST", {
								message: e.message,
								code: e.code,
							});
						});
				}

				await ctx.context.adapter.update({
					model: "subscription",
					update: {
						stripeScheduleId: null,
						updatedAt: new Date(),
					},
					where: [
						{
							field: "id",
							value: subscription.id,
						},
					],
				});
				const releasedSub = await client.subscriptions.retrieve(
					subscription.stripeSubscriptionId,
				);
				return ctx.json(releasedSub);
			}

			// Handle pending cancellation on the subscription this row points to.
			if (!subscription.stripeSubscriptionId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}
			const activeSubscription = await retrieveStripeSubscription(
				client,
				ctx,
				subscription.stripeSubscriptionId,
			);
			if (!activeSubscription || !isActiveOrTrialing(activeSubscription)) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
				);
			}

			// Clear scheduled cancellation based on Stripe subscription state
			// Note: Stripe doesn't accept both `cancel_at` and `cancel_at_period_end` simultaneously
			const updateParams: Stripe.SubscriptionUpdateParams = {};
			if (activeSubscription.cancel_at) {
				updateParams.cancel_at = "";
			} else if (activeSubscription.cancel_at_period_end) {
				updateParams.cancel_at_period_end = false;
			}

			const newSub = await client.subscriptions
				.update(activeSubscription.id, updateParams)
				.catch((e) => {
					throw ctx.error("BAD_REQUEST", {
						message: e.message,
						code: e.code,
					});
				});

			await ctx.context.adapter.update({
				model: "subscription",
				update: {
					cancelAtPeriodEnd: false,
					cancelAt: null,
					canceledAt: null,
					updatedAt: new Date(),
				},
				where: [
					{
						field: "id",
						value: subscription.id,
					},
				],
			});

			return ctx.json(newSub);
		},
	);
};

const listActiveSubscriptionsQuerySchema = z.optional(
	z.object({
		referenceId: z
			.string()
			.meta({
				description: "Reference id of the subscription to list. Eg: '123'",
			})
			.optional(),
		/**
		 * Customer type for the subscription.
		 * - `user`: User owns the subscription (default)
		 * - `organization`: Organization owns the subscription
		 */
		customerType: z
			.enum(["user", "organization"])
			.meta({
				description:
					'Customer type for the subscription. Eg: "user" or "organization"',
			})
			.optional(),
	}),
);
/**
 * ### Endpoint
 *
 * GET `/subscription/list`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.listActiveSubscriptions`
 *
 * **client:**
 * `authClient.subscription.list`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/stripe#api-method-subscription-list)
 */
export const listActiveSubscriptions = (options: StripeOptions) => {
	return createAuthEndpoint(
		"/subscription/list",
		{
			method: "GET",
			query: listActiveSubscriptionsQuerySchema,
			metadata: {
				openapi: {
					operationId: "listActiveSubscriptions",
				},
			},
			use: [
				stripeSessionMiddleware,
				referenceMiddleware(options, "list-subscription"),
			],
		},
		async (ctx) => {
			const referenceId = ctx.context.referenceId;

			const subscriptions = await ctx.context.adapter.findMany<Subscription>({
				model: "subscription",
				where: [
					{
						field: "referenceId",
						value: referenceId,
					},
					activeOrTrialingStatusWhere,
				],
			});
			if (!subscriptions.length) {
				return [];
			}
			const plans = await getPlans(options.subscription);
			if (!plans) {
				return [];
			}
			const subs = subscriptions.map((sub) => {
				const plan = plans.find(
					(p) => p.name.toLowerCase() === sub.plan.toLowerCase(),
				);
				const priceId =
					sub.billingInterval === "year"
						? (plan?.annualDiscountPriceId ?? plan?.priceId)
						: plan?.priceId;
				return {
					...sub,
					limits: plan?.limits,
					priceId,
				};
			});
			return ctx.json(subs);
		},
	);
};

const subscriptionSuccessQuerySchema = z
	.object({
		callbackURL: z.string().optional(),
		checkoutSessionId: z.string().optional(),
	})
	.optional();

/**
 * Fill the Stripe "{CHECKOUT_SESSION_ID}" template variable in callbackURL.
 * @see https://docs.stripe.com/payments/checkout/custom-success-page?payment-ui=stripe-hosted#modify-the-success-url
 */
function fillCheckoutSessionId(callbackURL: string, checkoutSessionId: string) {
	return callbackURL.replaceAll("{CHECKOUT_SESSION_ID}", checkoutSessionId);
}

export const subscriptionSuccess = (options: StripeOptions) => {
	const client = options.stripeClient;
	return createAuthEndpoint(
		"/subscription/success",
		{
			method: "GET",
			query: subscriptionSuccessQuerySchema,
			metadata: {
				openapi: {
					operationId: "handleSubscriptionSuccess",
				},
			},
			use: [
				originCheck((ctx) => {
					const { callbackURL, checkoutSessionId } = ctx.query ?? {};
					if (!callbackURL || !checkoutSessionId) {
						return callbackURL;
					}
					// The handler redirects to the filled value, so check it too.
					return [
						callbackURL,
						fillCheckoutSessionId(callbackURL, checkoutSessionId),
					];
				}),
			],
		},
		async (ctx) => {
			let callbackURL = ctx.query?.callbackURL || "/";

			const session = await getSessionFromCtx<User & WithStripeCustomerId>(ctx);
			if (!session) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			// checkoutSessionId is substituted by Stripe from the {CHECKOUT_SESSION_ID}
			// template variable in success_url when redirecting after checkout.
			if (!ctx.query?.checkoutSessionId) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			callbackURL = fillCheckoutSessionId(
				callbackURL,
				ctx.query.checkoutSessionId,
			);

			// Resolve subscriptionId from Stripe checkout session metadata.
			// The metadata is set server-side when creating the checkout session,
			// so it cannot be tampered with — no ownership check needed.
			const checkoutSession = await client.checkout.sessions
				.retrieve(ctx.query.checkoutSessionId)
				.catch((error) => {
					ctx.context.logger.error(
						"Error retrieving checkout session from Stripe",
						error,
					);
					return null;
				});
			if (!checkoutSession) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const checkoutMeta = subscriptionMetadata.get(checkoutSession.metadata);
			const { subscriptionId } = checkoutMeta;
			const referenceId =
				checkoutSession.client_reference_id || checkoutMeta.referenceId;
			if (!subscriptionId) {
				ctx.context.logger.warn(
					`No subscriptionId in checkout session metadata: ${checkoutSession.id}`,
				);
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const subscription = await ctx.context.adapter.findOne<Subscription>({
				model: "subscription",
				where: [
					{
						field: "id",
						value: subscriptionId,
					},
				],
			});
			if (!subscription) {
				ctx.context.logger.warn(
					`Subscription record not found for subscriptionId: ${subscriptionId}`,
				);
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			if (referenceId && subscription.referenceId !== referenceId) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			// Already active, trialing, or canceled — do not overwrite
			if (
				isActiveOrTrialing(subscription) ||
				subscription.status === "canceled"
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const sessionCustomerId = getStripeId(checkoutSession.customer);
			if (
				sessionCustomerId &&
				subscription.stripeCustomerId &&
				subscription.stripeCustomerId !== sessionCustomerId
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			// Activate from the subscription this checkout session created, not from
			// whichever active subscription the customer happens to have.
			// `subscription` is an expandable field, so it can be an id or an object.
			const stripeSubscriptionId = getStripeId(checkoutSession.subscription);
			if (
				!stripeSubscriptionId ||
				checkoutSession.payment_status === "unpaid" ||
				(subscription.stripeSubscriptionId === stripeSubscriptionId &&
					isTerminalSubscriptionStatus(subscription.status))
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const stripeSubscription = await client.subscriptions
				.retrieve(stripeSubscriptionId)
				.catch((error) => {
					ctx.context.logger.error(
						"Error fetching subscription from Stripe",
						error,
					);
					throw ctx.redirect(getUrl(ctx, callbackURL));
				});
			if (!stripeSubscription) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const subCustomerId = getStripeId(stripeSubscription.customer);
			if (
				sessionCustomerId &&
				subCustomerId &&
				sessionCustomerId !== subCustomerId
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}
			const effectiveCustomerId = sessionCustomerId ?? subCustomerId;
			if (
				effectiveCustomerId &&
				subscription.stripeCustomerId &&
				subscription.stripeCustomerId !== effectiveCustomerId
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			if (
				stripeSubscription.status === "incomplete" ||
				isTerminalSubscriptionStatus(stripeSubscription.status)
			) {
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			if (
				subscription.stripeSubscriptionId &&
				subscription.stripeSubscriptionId !== stripeSubscription.id
			) {
				const boundSubscription = await client.subscriptions
					.retrieve(subscription.stripeSubscriptionId)
					.catch((error) => {
						if (error?.code === "resource_missing") {
							return null;
						}
						ctx.context.logger.error(
							"Error fetching bound subscription from Stripe",
							error,
						);
						throw ctx.redirect(getUrl(ctx, callbackURL));
					});
				const canRebind =
					boundSubscription === null ||
					isTerminalSubscriptionStatus(boundSubscription.status) ||
					boundSubscription.status === "incomplete";
				if (!canRebind) {
					throw ctx.redirect(getUrl(ctx, callbackURL));
				}
			}

			const resolved = await resolvePlanItem(
				options,
				stripeSubscription.items.data,
			);
			if (!resolved) {
				ctx.context.logger.warn(
					`No subscription items found for Stripe subscription ${stripeSubscription.id}`,
				);
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const { item: subscriptionItem, plan } = resolved;
			if (!plan) {
				ctx.context.logger.warn(
					`Plan not found for price ${subscriptionItem.price.id}`,
				);
				throw ctx.redirect(getUrl(ctx, callbackURL));
			}

			const seats =
				resolveQuantity(
					stripeSubscription.items.data,
					subscriptionItem,
					plan.seatPriceId,
				) || 1;

			await ctx.context.adapter.update({
				model: "subscription",
				update: {
					...(stripeSubscription.trial_start && stripeSubscription.trial_end
						? {
								trialStart: new Date(stripeSubscription.trial_start * 1000),
								trialEnd: new Date(stripeSubscription.trial_end * 1000),
							}
						: {}),
					status: stripeSubscription.status,
					seats,
					plan: plan.name.toLowerCase(),
					billingInterval: subscriptionItem.price.recurring?.interval,
					periodEnd: new Date(subscriptionItem.current_period_end * 1000),
					periodStart: new Date(subscriptionItem.current_period_start * 1000),
					stripeSubscriptionId: stripeSubscription.id,
					updatedAt: new Date(),
					cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end,
					cancelAt: stripeSubscription.cancel_at
						? new Date(stripeSubscription.cancel_at * 1000)
						: null,
					canceledAt: stripeSubscription.canceled_at
						? new Date(stripeSubscription.canceled_at * 1000)
						: null,
					endedAt: stripeSubscription.ended_at
						? new Date(stripeSubscription.ended_at * 1000)
						: null,
				},
				where: [
					{
						field: "id",
						value: subscription.id,
					},
				],
			});

			throw ctx.redirect(getUrl(ctx, callbackURL));
		},
	);
};

const createBillingPortalBodySchema = z.object({
	/**
	 * The IETF language tag of the locale Customer Portal is displayed in.
	 * If not provided or set to `auto`, the browser's locale is used.
	 */
	locale: z
		.custom<CheckoutSessionLocale>((localization) => {
			return typeof localization === "string";
		})
		.meta({
			description:
				"The IETF language tag of the locale Customer Portal is displayed in. Eg: 'en', 'ko'. If not provided or set to `auto`, the browser's locale is used.",
		})
		.optional(),
	referenceId: z.string().optional(),
	/**
	 * Customer type for the subscription.
	 * - `user`: User owns the subscription (default)
	 * - `organization`: Organization owns the subscription
	 */
	customerType: z
		.enum(["user", "organization"])
		.meta({
			description:
				'Customer type for the subscription. Eg: "user" or "organization"',
		})
		.optional(),
	returnUrl: z.string().default("/"),
	/**
	 * Disable Redirect
	 */
	disableRedirect: z
		.boolean()
		.meta({
			description:
				"Disable redirect after creating billing portal session. Eg: true",
		})
		.default(false),
});

export const createBillingPortal = (options: StripeOptions) => {
	const client = options.stripeClient;
	return createAuthEndpoint(
		"/subscription/billing-portal",
		{
			method: "POST",
			body: createBillingPortalBodySchema,
			metadata: {
				openapi: {
					operationId: "createBillingPortal",
				},
			},
			use: [
				stripeSessionMiddleware,
				referenceMiddleware(options, "billing-portal"),
				originCheck((ctx) => ctx.body.returnUrl),
			],
		},
		async (ctx) => {
			const { user } = ctx.context.session;
			const customerType = ctx.context.customerType;
			const referenceId = ctx.context.referenceId;

			let customerId: string | undefined;

			if (customerType === "organization") {
				// Organization billing portal - get customer ID from organization
				const org = await ctx.context.adapter.findOne<
					Organization & WithStripeCustomerId
				>({
					model: "organization",
					where: [{ field: "id", value: referenceId }],
				});
				customerId = org?.stripeCustomerId;

				if (!customerId) {
					// Fallback to subscription's stripeCustomerId
					const subscription = await findActiveOrTrialingSubscription(
						ctx.context.adapter,
						referenceId,
					);
					customerId = subscription?.stripeCustomerId;
				}
			} else {
				// User billing portal
				customerId = user.stripeCustomerId;
				if (!customerId) {
					const subscription = await findActiveOrTrialingSubscription(
						ctx.context.adapter,
						referenceId,
					);

					customerId = subscription?.stripeCustomerId;
				}
			}
			if (!customerId) {
				throw APIError.from("NOT_FOUND", STRIPE_ERROR_CODES.CUSTOMER_NOT_FOUND);
			}

			try {
				const { url } = await client.billingPortal.sessions.create({
					locale: ctx.body.locale,
					customer: customerId,
					return_url: getUrl(ctx, ctx.body.returnUrl),
				});

				return ctx.json({
					url,
					redirect: !ctx.body.disableRedirect,
				});
			} catch (error: any) {
				ctx.context.logger.error(
					"Error creating billing portal session",
					error,
				);
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					STRIPE_ERROR_CODES.UNABLE_TO_CREATE_BILLING_PORTAL,
				);
			}
		},
	);
};

export const stripeWebhook = (options: StripeOptions) => {
	const client = options.stripeClient;
	return createAuthEndpoint(
		"/stripe/webhook",
		{
			method: "POST",
			metadata: {
				...HIDE_METADATA,
				openapi: {
					operationId: "handleStripeWebhook",
				},
			},
			cloneRequest: true,
			disableBody: true, // Don't parse the body
		},
		async (ctx) => {
			if (!ctx.request?.body) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.INVALID_REQUEST_BODY,
				);
			}

			const sig = ctx.request.headers.get("stripe-signature");
			if (!sig) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.STRIPE_SIGNATURE_NOT_FOUND,
				);
			}

			const webhookSecret = options.stripeWebhookSecret;
			if (!webhookSecret) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					STRIPE_ERROR_CODES.STRIPE_WEBHOOK_SECRET_NOT_FOUND,
				);
			}

			const payload = await ctx.request.text();

			let event: Stripe.Event;
			try {
				// Support both Stripe v18 (constructEvent) and v19+ (constructEventAsync)
				if (typeof client.webhooks.constructEventAsync === "function") {
					// Stripe v19+ - use async method
					event = await client.webhooks.constructEventAsync(
						payload,
						sig,
						webhookSecret,
					);
				} else {
					// Stripe v18 - use sync method
					event = client.webhooks.constructEvent(payload, sig, webhookSecret);
				}
			} catch (err: any) {
				ctx.context.logger.error(`${err.message}`);
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.FAILED_TO_CONSTRUCT_STRIPE_EVENT,
				);
			}
			if (!event) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.FAILED_TO_CONSTRUCT_STRIPE_EVENT,
				);
			}
			try {
				switch (event.type) {
					case "checkout.session.completed":
					case "checkout.session.async_payment_succeeded":
						await onCheckoutSessionCompleted(ctx, options, event);
						await options.onEvent?.(event);
						break;
					case "checkout.session.async_payment_failed":
						await onCheckoutSessionAsyncPaymentFailed(ctx, options, event);
						await options.onEvent?.(event);
						break;
					case "customer.subscription.created":
						await onSubscriptionCreated(ctx, options, event);
						await options.onEvent?.(event);
						break;
					case "customer.subscription.updated":
						await onSubscriptionUpdated(ctx, options, event);
						await options.onEvent?.(event);
						break;
					case "customer.subscription.deleted":
						await onSubscriptionDeleted(ctx, options, event);
						await options.onEvent?.(event);
						break;
					default:
						await options.onEvent?.(event);
						break;
				}
			} catch (e: any) {
				ctx.context.logger.error(`Stripe webhook failed. Error: ${e.message}`);
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.STRIPE_WEBHOOK_ERROR,
				);
			}
			return ctx.json({ success: true });
		},
	);
};
