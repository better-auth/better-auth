import type { GenericEndpointContext } from "@better-auth/core";
import type { User } from "@better-auth/core/db";
import type Stripe from "stripe";
import { customerMetadata, subscriptionMetadata } from "./metadata";
import type { CustomerType, StripeOptions, Subscription } from "./types";
import {
	isActiveOrTrialing,
	isPendingCancel,
	isStripePendingCancel,
	resolvePlanItem,
	resolveQuantity,
} from "./utils";

/**
 * Find organization or user by stripeCustomerId.
 * @internal
 */
async function findReferenceByStripeCustomerId(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	stripeCustomerId: string,
): Promise<{ customerType: CustomerType; referenceId: string } | null> {
	const findCandidates = (model: CustomerType) =>
		ctx.context.adapter.findMany<Pick<User, "id">>({
			model,
			where: [{ field: "stripeCustomerId", value: stripeCustomerId }],
			limit: 2,
		});

	const orgs = options.organization?.enabled
		? await findCandidates("organization")
		: [];
	const users = await findCandidates("user");
	if (orgs.length + users.length < 2) {
		if (orgs[0])
			return { customerType: "organization", referenceId: orgs[0].id };
		if (users[0]) return { customerType: "user", referenceId: users[0].id };
		return null;
	}

	// Several records hold this id, so the owner recorded on the Stripe
	// customer decides.
	const customer =
		await options.stripeClient.customers.retrieve(stripeCustomerId);
	const { customerType, userId, organizationId } = customerMetadata.get(
		customer.deleted ? null : customer.metadata,
	);
	const namesOwner = customerType === "user" || customerType === "organization";
	const referenceId = customerType === "organization" ? organizationId : userId;
	if (!namesOwner || !referenceId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Multiple records share stripeCustomerId ${stripeCustomerId} and the customer does not identify its owner`,
		);
		return null;
	}
	const mismatch = `Stripe webhook warning: The owner recorded on Stripe customer ${stripeCustomerId} does not hold that customer id`;
	if (customerType === "organization" && !options.organization?.enabled) {
		ctx.context.logger.warn(mismatch);
		return null;
	}
	const record = await ctx.context.adapter.findOne<Pick<User, "id">>({
		model: customerType,
		where: [
			{ field: "stripeCustomerId", value: stripeCustomerId },
			{ field: "id", value: referenceId },
		],
	});
	if (!record) {
		ctx.context.logger.warn(mismatch);
		return null;
	}
	return { customerType, referenceId: record.id };
}

export async function onCheckoutSessionCompleted(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	try {
		const client = options.stripeClient;
		const checkoutSession = event.data.object as Stripe.Checkout.Session;
		/**
		 * Only `subscription` mode is currently supported.
		 * @see https://docs.stripe.com/api/checkout/sessions/object#checkout_session_object-mode
		 */
		if (
			checkoutSession.mode !== "subscription" ||
			!options.subscription?.enabled
		) {
			return;
		}
		const subscription = await client.subscriptions.retrieve(
			checkoutSession.subscription as string,
		);
		const resolved = await resolvePlanItem(options, subscription.items.data);
		if (!resolved) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${subscription.id} has no items matching a configured plan`,
			);
			return;
		}

		const { item: subscriptionItem, plan } = resolved;
		if (plan) {
			const checkoutMeta = subscriptionMetadata.get(checkoutSession?.metadata);
			const referenceId =
				checkoutSession?.client_reference_id || checkoutMeta.referenceId;
			const { subscriptionId } = checkoutMeta;
			const seats = resolveQuantity(
				subscription.items.data,
				subscriptionItem,
				plan.seatPriceId,
			);
			if (referenceId && subscriptionId) {
				const trial =
					subscription.trial_start && subscription.trial_end
						? {
								trialStart: new Date(subscription.trial_start * 1000),
								trialEnd: new Date(subscription.trial_end * 1000),
							}
						: {};

				let dbSubscription = await ctx.context.adapter.update<Subscription>({
					model: "subscription",
					update: {
						...trial,
						plan: plan.name.toLowerCase(),
						status: subscription.status,
						updatedAt: new Date(),
						periodStart: new Date(subscriptionItem.current_period_start * 1000),
						periodEnd: new Date(subscriptionItem.current_period_end * 1000),
						stripeSubscriptionId: checkoutSession.subscription as string,
						cancelAtPeriodEnd: subscription.cancel_at_period_end,
						cancelAt: subscription.cancel_at
							? new Date(subscription.cancel_at * 1000)
							: null,
						canceledAt: subscription.canceled_at
							? new Date(subscription.canceled_at * 1000)
							: null,
						endedAt: subscription.ended_at
							? new Date(subscription.ended_at * 1000)
							: null,
						seats: seats,
						billingInterval: subscriptionItem.price.recurring?.interval,
					},
					where: [
						{
							field: "id",
							value: subscriptionId,
						},
					],
				});

				if (trial.trialStart && plan.freeTrial?.onTrialStart) {
					await plan.freeTrial.onTrialStart(dbSubscription as Subscription);
				}

				if (!dbSubscription) {
					dbSubscription = await ctx.context.adapter.findOne<Subscription>({
						model: "subscription",
						where: [
							{
								field: "id",
								value: subscriptionId,
							},
						],
					});
				}
				await options.subscription?.onSubscriptionComplete?.(
					{
						event,
						subscription: dbSubscription as Subscription,
						stripeSubscription: subscription,
						plan,
					},
					ctx,
				);
				return;
			}
		}
	} catch (e: any) {
		ctx.context.logger.error(`Stripe webhook failed. Error: ${e.message}`);
		throw e;
	}
}

/**
 * Stripe never reactivates a subscription in one of these statuses.
 */
const hasEnded = (status: string | null | undefined) =>
	status === "canceled" || status === "incomplete_expired";

export async function onSubscriptionCreated(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	try {
		if (!options.subscription?.enabled) {
			return;
		}

		const stripeSubscriptionCreated = event.data.object as Stripe.Subscription;
		const stripeCustomerId = stripeSubscriptionCreated.customer?.toString();
		if (!stripeCustomerId) {
			ctx.context.logger.warn(
				`Stripe webhook warning: customer.subscription.created event received without customer ID`,
			);
			return;
		}

		// Check if subscription already exists in database
		const { subscriptionId } = subscriptionMetadata.get(
			stripeSubscriptionCreated.metadata,
		);
		const existingSubscription =
			await ctx.context.adapter.findOne<Subscription>({
				model: "subscription",
				where: subscriptionId
					? [{ field: "id", value: subscriptionId }]
					: [
							{
								field: "stripeSubscriptionId",
								value: stripeSubscriptionCreated.id,
							},
						], // Probably won't match since it's not set yet
			});
		if (existingSubscription) {
			// checkout.session.completed owns rows that checkout pre-created
			if (subscriptionId) {
				ctx.context.logger.info(
					`Stripe webhook: Subscription already exists in database (id: ${existingSubscription.id}), skipping creation`,
				);
				return;
			}

			// A redelivery of this event after its row was written: the first attempt's
			// onSubscriptionCreated may have failed. The row is left as is so an older
			// event can't overwrite newer state.
			if (hasEnded(existingSubscription.status)) {
				ctx.context.logger.info(
					`Stripe webhook: Subscription ${existingSubscription.id} has already ended, skipping onSubscriptionCreated`,
				);
				return;
			}
			ctx.context.logger.info(
				`Stripe webhook: Subscription already exists in database (id: ${existingSubscription.id}), re-running onSubscriptionCreated`,
			);
			const resolvedExisting = await resolvePlanItem(
				options,
				stripeSubscriptionCreated.items.data,
			);
			if (resolvedExisting?.plan) {
				await options.subscription.onSubscriptionCreated?.({
					event,
					subscription: existingSubscription,
					stripeSubscription: stripeSubscriptionCreated,
					plan: resolvedExisting.plan,
				});
			}
			return;
		}

		// Find reference
		const reference = await findReferenceByStripeCustomerId(
			ctx,
			options,
			stripeCustomerId,
		);
		if (!reference) {
			ctx.context.logger.warn(
				`Stripe webhook warning: No user or organization found with stripeCustomerId: ${stripeCustomerId}`,
			);
			return;
		}
		const { referenceId, customerType } = reference;

		const resolved = await resolvePlanItem(
			options,
			stripeSubscriptionCreated.items.data,
		);
		if (!resolved) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${stripeSubscriptionCreated.id} has no items matching a configured plan`,
			);
			return;
		}

		const { item: subscriptionItem, plan } = resolved;
		if (!plan) {
			ctx.context.logger.warn(
				`Stripe webhook warning: No matching plan found for priceId: ${subscriptionItem.price.id}`,
			);
			return;
		}

		const seats = resolveQuantity(
			stripeSubscriptionCreated.items.data,
			subscriptionItem,
			plan.seatPriceId,
		);
		const periodStart = new Date(subscriptionItem.current_period_start * 1000);
		const periodEnd = new Date(subscriptionItem.current_period_end * 1000);

		const trial =
			stripeSubscriptionCreated.trial_start &&
			stripeSubscriptionCreated.trial_end
				? {
						trialStart: new Date(stripeSubscriptionCreated.trial_start * 1000),
						trialEnd: new Date(stripeSubscriptionCreated.trial_end * 1000),
					}
				: {};

		// Create the subscription in the database
		const newSubscription = await ctx.context.adapter.create<Subscription>({
			model: "subscription",
			data: {
				...trial,
				...(plan.limits ? { limits: plan.limits } : {}),
				referenceId,
				stripeCustomerId,
				stripeSubscriptionId: stripeSubscriptionCreated.id,
				// Stripe's enums are open since stripe-node 22.4 (they include `OtherString`);
				// store the value as-is, as the update paths already do.
				status: stripeSubscriptionCreated.status as Subscription["status"],
				plan: plan.name.toLowerCase(),
				periodStart,
				periodEnd,
				seats,
				billingInterval: subscriptionItem.price.recurring
					?.interval as Subscription["billingInterval"],
			},
		});

		ctx.context.logger.info(
			`Stripe webhook: Created subscription ${stripeSubscriptionCreated.id} for ${customerType} ${referenceId} from dashboard`,
		);

		await options.subscription.onSubscriptionCreated?.({
			event,
			subscription: newSubscription,
			stripeSubscription: stripeSubscriptionCreated,
			plan,
		});
	} catch (error: any) {
		ctx.context.logger.error(`Stripe webhook failed. Error: ${error}`);
		throw error;
	}
}

export async function onSubscriptionUpdated(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	try {
		if (!options.subscription?.enabled) {
			return;
		}
		const stripeSubscriptionUpdated = event.data.object as Stripe.Subscription;
		const resolved = await resolvePlanItem(
			options,
			stripeSubscriptionUpdated.items.data,
		);
		if (!resolved) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${stripeSubscriptionUpdated.id} has no items matching a configured plan`,
			);
			return;
		}

		const { item: subscriptionItem, plan } = resolved;

		const { subscriptionId } = subscriptionMetadata.get(
			stripeSubscriptionUpdated.metadata,
		);
		const customerId = stripeSubscriptionUpdated.customer?.toString();
		let subscription = await ctx.context.adapter.findOne<Subscription>({
			model: "subscription",
			where: subscriptionId
				? [{ field: "id", value: subscriptionId }]
				: [
						{
							field: "stripeSubscriptionId",
							value: stripeSubscriptionUpdated.id,
						},
					],
		});
		if (!subscription) {
			const subs = await ctx.context.adapter.findMany<Subscription>({
				model: "subscription",
				where: [{ field: "stripeCustomerId", value: customerId }],
			});
			if (subs.length > 1) {
				const activeSub = subs.find((sub: Subscription) =>
					isActiveOrTrialing(sub),
				);
				if (!activeSub) {
					ctx.context.logger.warn(
						`Stripe webhook error: Multiple subscriptions found for customerId: ${customerId} and no active subscription is found`,
					);
					return;
				}
				subscription = activeSub;
			} else {
				const [onlySub] = subs;
				if (!onlySub) {
					// An update can arrive before customer.subscription.created. Retry it when that
					// event would create the row: a configured plan and a known user or organization.
					const reference =
						plan && customerId
							? await findReferenceByStripeCustomerId(ctx, options, customerId)
							: null;
					if (reference) {
						throw new Error(
							`No subscription row yet for ${stripeSubscriptionUpdated.id} (${reference.customerType} ${reference.referenceId})`,
						);
					}
					ctx.context.logger.warn(
						`Stripe webhook warning: No subscription found for customerId: ${customerId}`,
					);
					return;
				}
				subscription = onlySub;
			}
		}

		// Stripe never reactivates an ended subscription, so an update for a non-ended
		// status is older than the deletion already applied. This happens when Stripe
		// retries a failed update after customer.subscription.deleted.
		if (
			subscription.stripeSubscriptionId === stripeSubscriptionUpdated.id &&
			hasEnded(subscription.status) &&
			!hasEnded(stripeSubscriptionUpdated.status)
		) {
			ctx.context.logger.info(
				`Stripe webhook: Subscription ${subscription.id} has already ended, skipping update to ${stripeSubscriptionUpdated.status}`,
			);
			return;
		}

		const seats = plan
			? resolveQuantity(
					stripeSubscriptionUpdated.items.data,
					subscriptionItem,
					plan.seatPriceId,
				)
			: subscriptionItem.quantity;

		const trial =
			stripeSubscriptionUpdated.trial_start &&
			stripeSubscriptionUpdated.trial_end
				? {
						trialStart: new Date(stripeSubscriptionUpdated.trial_start * 1000),
						trialEnd: new Date(stripeSubscriptionUpdated.trial_end * 1000),
					}
				: {};

		const subscriptionUpdated = await ctx.context.adapter.update<Subscription>({
			model: "subscription",
			update: {
				...trial,
				...(plan
					? {
							plan: plan.name.toLowerCase(),
							limits: plan.limits,
						}
					: {}),
				updatedAt: new Date(),
				status: stripeSubscriptionUpdated.status,
				periodStart: new Date(subscriptionItem.current_period_start * 1000),
				periodEnd: new Date(subscriptionItem.current_period_end * 1000),
				cancelAtPeriodEnd: stripeSubscriptionUpdated.cancel_at_period_end,
				cancelAt: stripeSubscriptionUpdated.cancel_at
					? new Date(stripeSubscriptionUpdated.cancel_at * 1000)
					: null,
				canceledAt: stripeSubscriptionUpdated.canceled_at
					? new Date(stripeSubscriptionUpdated.canceled_at * 1000)
					: null,
				endedAt: stripeSubscriptionUpdated.ended_at
					? new Date(stripeSubscriptionUpdated.ended_at * 1000)
					: null,
				seats,
				stripeSubscriptionId: stripeSubscriptionUpdated.id,
				billingInterval: subscriptionItem.price.recurring?.interval,
				stripeScheduleId: stripeSubscriptionUpdated.schedule
					? typeof stripeSubscriptionUpdated.schedule === "string"
						? stripeSubscriptionUpdated.schedule
						: stripeSubscriptionUpdated.schedule.id
					: null,
			},
			where: [
				{
					field: "id",
					value: subscription.id,
				},
			],
		});
		// Practically unreachable. A null here means the row was deleted between the read above and this update.
		if (!subscriptionUpdated) {
			throw new Error(
				`Subscription ${subscription.id} update returned no row (likely deleted concurrently)`,
			);
		}

		// Stripe's state before this event. A redelivery sees the row already
		// updated, so transitions are also read from the event's previous_attributes.
		const stripeSubscriptionBefore: Stripe.Subscription = {
			...stripeSubscriptionUpdated,
			...(event.type === "customer.subscription.updated"
				? event.data.previous_attributes
				: {}),
		};
		const wasTrialing =
			subscription.status === "trialing" ||
			stripeSubscriptionBefore.status === "trialing";

		const isNewCancellation =
			stripeSubscriptionUpdated.status === "active" &&
			isStripePendingCancel(stripeSubscriptionUpdated) &&
			(!isPendingCancel(subscription) ||
				!isStripePendingCancel(stripeSubscriptionBefore));
		if (isNewCancellation) {
			await options.subscription.onSubscriptionCancel?.({
				event,
				subscription: subscriptionUpdated,
				stripeSubscription: stripeSubscriptionUpdated,
				cancellationDetails:
					stripeSubscriptionUpdated.cancellation_details || undefined,
			});
		}
		await options.subscription.onSubscriptionUpdate?.({
			event,
			subscription: subscriptionUpdated,
			stripeSubscription: stripeSubscriptionUpdated,
		});
		if (plan) {
			if (
				stripeSubscriptionUpdated.status === "active" &&
				wasTrialing &&
				plan.freeTrial?.onTrialEnd
			) {
				await plan.freeTrial.onTrialEnd(
					{ subscription: subscriptionUpdated },
					ctx,
				);
			}
			if (
				stripeSubscriptionUpdated.status === "incomplete_expired" &&
				wasTrialing &&
				plan.freeTrial?.onTrialExpired
			) {
				await plan.freeTrial.onTrialExpired(subscriptionUpdated, ctx);
			}
		}
	} catch (error: any) {
		ctx.context.logger.error(`Stripe webhook failed. Error: ${error}`);
		throw error;
	}
}

export async function onSubscriptionDeleted(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	if (!options.subscription?.enabled) {
		return;
	}
	try {
		const stripeSubscriptionDeleted = event.data.object as Stripe.Subscription;
		const subscriptionId = stripeSubscriptionDeleted.id;
		const subscription = await ctx.context.adapter.findOne<Subscription>({
			model: "subscription",
			where: [
				{
					field: "stripeSubscriptionId",
					value: subscriptionId,
				},
			],
		});
		if (subscription) {
			const trial =
				stripeSubscriptionDeleted.trial_start &&
				stripeSubscriptionDeleted.trial_end
					? {
							trialStart: new Date(
								stripeSubscriptionDeleted.trial_start * 1000,
							),
							trialEnd: new Date(stripeSubscriptionDeleted.trial_end * 1000),
						}
					: {};
			const subscriptionUpdated =
				await ctx.context.adapter.update<Subscription>({
					model: "subscription",
					where: [
						{
							field: "id",
							value: subscription.id,
						},
					],
					update: {
						...trial,
						status: "canceled",
						updatedAt: new Date(),
						cancelAtPeriodEnd: stripeSubscriptionDeleted.cancel_at_period_end,
						cancelAt: stripeSubscriptionDeleted.cancel_at
							? new Date(stripeSubscriptionDeleted.cancel_at * 1000)
							: null,
						canceledAt: stripeSubscriptionDeleted.canceled_at
							? new Date(stripeSubscriptionDeleted.canceled_at * 1000)
							: null,
						endedAt: stripeSubscriptionDeleted.ended_at
							? new Date(stripeSubscriptionDeleted.ended_at * 1000)
							: null,
						stripeScheduleId: null,
					},
				});
			// Practically unreachable. A null here means the row was deleted between the read above and this update.
			if (!subscriptionUpdated) {
				throw new Error(
					`Subscription ${subscription.id} update returned no row (likely deleted concurrently)`,
				);
			}
			await options.subscription.onSubscriptionDeleted?.({
				event,
				stripeSubscription: stripeSubscriptionDeleted,
				subscription: subscriptionUpdated,
			});
		} else {
			ctx.context.logger.warn(
				`Stripe webhook error: Subscription not found for subscriptionId: ${subscriptionId}`,
			);
		}
	} catch (error: any) {
		ctx.context.logger.error(`Stripe webhook failed. Error: ${error}`);
		throw error;
	}
}
