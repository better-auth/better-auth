import type { GenericEndpointContext } from "@better-auth/core";
import type { User } from "@better-auth/core/db";
import type Stripe from "stripe";
import { customerMetadata, subscriptionMetadata } from "./metadata";
import type { CustomerType, StripeOptions, Subscription } from "./types";
import {
	getStripeId,
	isActiveOrTrialing,
	isPendingCancel,
	isStripePendingCancel,
	isTerminalSubscriptionStatus,
	resolvePlanItem,
	resolveQuantity,
} from "./utils";

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isResourceMissingError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "resource_missing"
	);
}

type CanonicalSubscriptionResult =
	| { status: "ok"; subscription: Stripe.Subscription }
	| { status: "missing" }
	| { status: "unavailable" };

/**
 * Retrieve the current Stripe subscription state so out-of-order webhook
 * snapshots cannot overwrite newer entitlement state.
 * @see https://docs.stripe.com/webhooks#event-ordering
 */
async function retrieveCanonicalSubscription(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	stripeSubscriptionId: string,
): Promise<CanonicalSubscriptionResult> {
	let retrieved: Stripe.Subscription | undefined;
	try {
		retrieved =
			await options.stripeClient.subscriptions.retrieve(stripeSubscriptionId);
	} catch (error: unknown) {
		if (isResourceMissingError(error)) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${stripeSubscriptionId} no longer exists in Stripe, skipping`,
			);
			return { status: "missing" };
		}
		throw error;
	}
	if (!retrieved) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Failed to retrieve subscription ${stripeSubscriptionId} from Stripe, skipping`,
		);
		return { status: "unavailable" };
	}
	return { status: "ok", subscription: retrieved };
}

/**
 * Resolve the local subscription row owned by a Stripe subscription webhook.
 * Matches only by `stripeSubscriptionId` first, then by `metadata.subscriptionId`
 * when the customer matches and the row is unbound or bound to the same Stripe
 * subscription ID. Fails closed otherwise.
 */
async function findSubscriptionForWebhook(
	ctx: GenericEndpointContext,
	stripeSubscription: Pick<Stripe.Subscription, "id" | "customer" | "metadata">,
): Promise<Subscription | null> {
	const customerId = getStripeId(stripeSubscription.customer);

	const byStripeId = await ctx.context.adapter.findOne<Subscription>({
		model: "subscription",
		where: [{ field: "stripeSubscriptionId", value: stripeSubscription.id }],
	});
	if (byStripeId) {
		if (
			customerId &&
			byStripeId.stripeCustomerId &&
			byStripeId.stripeCustomerId !== customerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${stripeSubscription.id} customer mismatch`,
			);
			return null;
		}
		return byStripeId;
	}

	const { subscriptionId, referenceId } = subscriptionMetadata.get(
		stripeSubscription.metadata,
	);
	if (!subscriptionId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription not found for subscriptionId: ${stripeSubscription.id}`,
		);
		return null;
	}
	if (!customerId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Cannot match subscription ${stripeSubscription.id} via metadata without customer ID`,
		);
		return null;
	}

	const byMetadataId = await ctx.context.adapter.findOne<Subscription>({
		model: "subscription",
		where: [{ field: "id", value: subscriptionId }],
	});
	if (!byMetadataId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription not found for subscriptionId: ${stripeSubscription.id}`,
		);
		return null;
	}
	if (
		!byMetadataId.stripeCustomerId ||
		byMetadataId.stripeCustomerId !== customerId
	) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription ${subscriptionId} customer mismatch for Stripe subscription ${stripeSubscription.id}`,
		);
		return null;
	}
	if (referenceId && byMetadataId.referenceId !== referenceId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription ${subscriptionId} referenceId mismatch for Stripe subscription ${stripeSubscription.id}`,
		);
		return null;
	}
	if (
		byMetadataId.stripeSubscriptionId &&
		byMetadataId.stripeSubscriptionId !== stripeSubscription.id
	) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription ${subscriptionId} is already bound to ${byMetadataId.stripeSubscriptionId}, skipping update for ${stripeSubscription.id}`,
		);
		return null;
	}
	return byMetadataId;
}

async function resolveCheckoutSubscriptionRow(
	ctx: GenericEndpointContext,
	checkoutSession: Stripe.Checkout.Session,
): Promise<{
	row: Subscription;
	stripeSubscriptionId: string | undefined;
	sessionCustomerId: string | undefined;
	referenceId: string;
} | null> {
	const checkoutMeta = subscriptionMetadata.get(checkoutSession?.metadata);
	const referenceId =
		checkoutSession?.client_reference_id || checkoutMeta.referenceId;
	const { subscriptionId } = checkoutMeta;
	if (!referenceId || !subscriptionId) {
		return null;
	}

	const row = await ctx.context.adapter.findOne<Subscription>({
		model: "subscription",
		where: [{ field: "id", value: subscriptionId }],
	});
	if (!row) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription record not found for subscriptionId: ${subscriptionId}`,
		);
		return null;
	}
	if (row.referenceId !== referenceId) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Checkout session ${checkoutSession.id} referenceId mismatch for subscription ${subscriptionId}`,
		);
		return null;
	}

	const sessionCustomerId = getStripeId(checkoutSession.customer);
	if (
		sessionCustomerId &&
		row.stripeCustomerId &&
		row.stripeCustomerId !== sessionCustomerId
	) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Checkout session ${checkoutSession.id} customer mismatch for subscription ${subscriptionId}`,
		);
		return null;
	}

	return {
		row,
		stripeSubscriptionId: getStripeId(checkoutSession.subscription),
		sessionCustomerId,
		referenceId,
	};
}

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
	const propagateRetrieveError =
		event.type === "checkout.session.async_payment_succeeded";
	let stage: "lookup" | "retrieve" | "apply" = "lookup";
	try {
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
		/**
		 * Delayed-notification payment methods (for example, ACH Direct Debit or bank
		 * transfers) deliver `checkout.session.completed` with `payment_status: "unpaid"`
		 * while funds are still clearing. Wait until payment clears before activating.
		 * @see https://docs.stripe.com/payments/checkout/fulfill-orders#delayed-notification
		 */
		if (checkoutSession.payment_status === "unpaid") {
			ctx.context.logger.info(
				`Stripe webhook: Checkout session ${checkoutSession.id} is unpaid, skipping activation until payment settles`,
			);
			return;
		}

		const resolvedRow = await resolveCheckoutSubscriptionRow(
			ctx,
			checkoutSession,
		);
		if (!resolvedRow) {
			return;
		}
		const { row, stripeSubscriptionId, sessionCustomerId } = resolvedRow;
		if (!stripeSubscriptionId) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Checkout session ${checkoutSession.id} has no subscription ID`,
			);
			return;
		}

		stage = "retrieve";
		const canonical = await retrieveCanonicalSubscription(
			ctx,
			options,
			stripeSubscriptionId,
		);
		stage = "apply";
		if (canonical.status !== "ok") {
			return;
		}
		const subscription = canonical.subscription;

		const subCustomerId = getStripeId(subscription.customer);
		if (
			sessionCustomerId &&
			subCustomerId &&
			sessionCustomerId !== subCustomerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Checkout session ${checkoutSession.id} customer does not match Stripe subscription ${subscription.id}`,
			);
			return;
		}
		const effectiveCustomerId = sessionCustomerId ?? subCustomerId;
		if (
			effectiveCustomerId &&
			row.stripeCustomerId &&
			row.stripeCustomerId !== effectiveCustomerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Stripe subscription ${subscription.id} customer mismatch for subscription ${row.id}`,
			);
			return;
		}

		if (
			row.status === "canceled" ||
			(row.stripeSubscriptionId === subscription.id &&
				isTerminalSubscriptionStatus(row.status))
		) {
			return;
		}

		const isDifferentBoundSubscription =
			!!row.stripeSubscriptionId &&
			row.stripeSubscriptionId !== subscription.id;
		if (isDifferentBoundSubscription) {
			// Never overwrite a row bound to another subscription with a non-live
			// (terminal or incomplete) replay.
			if (
				subscription.status === "incomplete" ||
				isTerminalSubscriptionStatus(subscription.status)
			) {
				ctx.context.logger.warn(
					`Stripe webhook warning: Subscription ${row.id} is bound to ${row.stripeSubscriptionId}, skipping non-live checkout ${checkoutSession.id} for ${subscription.id}`,
				);
				return;
			}
			// Decide rebinding from Stripe's canonical state for the bound
			// subscription so a stale local row can rebind after a missed cancel
			// webhook, while a still-live subscription is never overwritten.
			stage = "retrieve";
			const boundCanonical = await retrieveCanonicalSubscription(
				ctx,
				options,
				row.stripeSubscriptionId!,
			);
			stage = "apply";
			const canRebind =
				boundCanonical.status === "missing" ||
				(boundCanonical.status === "ok" &&
					(isTerminalSubscriptionStatus(boundCanonical.subscription.status) ||
						boundCanonical.subscription.status === "incomplete"));
			if (!canRebind) {
				ctx.context.logger.warn(
					`Stripe webhook warning: Subscription ${row.id} is already bound to live Stripe subscription ${row.stripeSubscriptionId}, skipping checkout ${checkoutSession.id}`,
				);
				return;
			}
		}

		const resolved = await resolvePlanItem(options, subscription.items.data);
		if (!resolved) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${subscription.id} has no items matching a configured plan`,
			);
			return;
		}

		const { item: subscriptionItem, plan } = resolved;
		if (!plan) {
			return;
		}

		if (subscription.status === "incomplete") {
			return;
		}

		const trial =
			subscription.trial_start && subscription.trial_end
				? {
						trialStart: new Date(subscription.trial_start * 1000),
						trialEnd: new Date(subscription.trial_end * 1000),
					}
				: {};

		if (isTerminalSubscriptionStatus(subscription.status)) {
			await ctx.context.adapter.update<Subscription>({
				model: "subscription",
				update: {
					...trial,
					status: subscription.status,
					stripeSubscriptionId: subscription.id,
					updatedAt: new Date(),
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
					stripeScheduleId: null,
				},
				where: [{ field: "id", value: row.id }],
			});
			return;
		}

		const seats = resolveQuantity(
			subscription.items.data,
			subscriptionItem,
			plan.seatPriceId,
		);

		const dbSubscription = await ctx.context.adapter.update<Subscription>({
			model: "subscription",
			update: {
				...trial,
				...(plan.limits ? { limits: plan.limits } : {}),
				plan: plan.name.toLowerCase(),
				status: subscription.status,
				updatedAt: new Date(),
				periodStart: new Date(subscriptionItem.current_period_start * 1000),
				periodEnd: new Date(subscriptionItem.current_period_end * 1000),
				stripeSubscriptionId: subscription.id,
				...(effectiveCustomerId && !row.stripeCustomerId
					? { stripeCustomerId: effectiveCustomerId }
					: {}),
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
				seats,
				billingInterval: subscriptionItem.price.recurring?.interval,
				stripeScheduleId: getStripeId(subscription.schedule) ?? null,
			},
			where: [
				{
					field: "id",
					value: row.id,
				},
			],
		});
		if (!dbSubscription) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${row.id} update returned no row (likely deleted concurrently), skipping callbacks`,
			);
			return;
		}

		if (trial.trialStart && plan.freeTrial?.onTrialStart) {
			await plan.freeTrial.onTrialStart(dbSubscription);
		}

		await options.subscription?.onSubscriptionComplete?.(
			{
				event,
				subscription: dbSubscription,
				stripeSubscription: subscription,
				plan,
			},
			ctx,
		);
	} catch (e: unknown) {
		if (propagateRetrieveError && stage === "retrieve") {
			throw e;
		}
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(e)}`,
		);
	}
}

export async function onCheckoutSessionAsyncPaymentFailed(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	const checkoutSession = event.data.object as Stripe.Checkout.Session;
	if (
		checkoutSession.mode !== "subscription" ||
		!options.subscription?.enabled
	) {
		return;
	}

	let resolvedRow: Awaited<ReturnType<typeof resolveCheckoutSubscriptionRow>>;
	try {
		resolvedRow = await resolveCheckoutSubscriptionRow(ctx, checkoutSession);
	} catch (e: unknown) {
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(e)}`,
		);
		return;
	}
	if (!resolvedRow) {
		return;
	}
	const { row, stripeSubscriptionId, sessionCustomerId } = resolvedRow;

	if (isTerminalSubscriptionStatus(row.status) || isActiveOrTrialing(row)) {
		return;
	}
	if (
		stripeSubscriptionId &&
		row.stripeSubscriptionId &&
		row.stripeSubscriptionId !== stripeSubscriptionId
	) {
		ctx.context.logger.warn(
			`Stripe webhook warning: Subscription ${row.id} is bound to ${row.stripeSubscriptionId}, skipping async payment failure for ${stripeSubscriptionId}`,
		);
		return;
	}

	if (!stripeSubscriptionId) {
		try {
			if (!row.stripeSubscriptionId) {
				await ctx.context.adapter.update<Subscription>({
					model: "subscription",
					update: {
						status: "incomplete_expired",
						updatedAt: new Date(),
					},
					where: [{ field: "id", value: row.id }],
				});
			}
		} catch (e: unknown) {
			ctx.context.logger.error(
				`Stripe webhook failed. Error: ${getErrorMessage(e)}`,
			);
		}
		return;
	}

	// Let transient Stripe API errors propagate so the webhook returns non-2xx
	// and Stripe retries delivery instead of dropping the update.
	const canonical = await retrieveCanonicalSubscription(
		ctx,
		options,
		stripeSubscriptionId,
	);

	try {
		if (canonical.status === "missing") {
			await ctx.context.adapter.update<Subscription>({
				model: "subscription",
				update: {
					status: "incomplete_expired",
					stripeSubscriptionId,
					updatedAt: new Date(),
				},
				where: [{ field: "id", value: row.id }],
			});
			return;
		}
		if (canonical.status !== "ok") {
			return;
		}

		const retrieved = canonical.subscription;
		const subCustomerId = getStripeId(retrieved.customer);
		if (
			sessionCustomerId &&
			subCustomerId &&
			sessionCustomerId !== subCustomerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Checkout session ${checkoutSession.id} customer does not match Stripe subscription ${retrieved.id}`,
			);
			return;
		}
		const effectiveCustomerId = sessionCustomerId ?? subCustomerId;
		if (
			effectiveCustomerId &&
			row.stripeCustomerId &&
			row.stripeCustomerId !== effectiveCustomerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Stripe subscription ${retrieved.id} customer mismatch for subscription ${row.id}`,
			);
			return;
		}

		// Never let a failed async-payment event activate an incomplete row.
		if (isActiveOrTrialing(retrieved)) {
			return;
		}

		const trial =
			retrieved.trial_start && retrieved.trial_end
				? {
						trialStart: new Date(retrieved.trial_start * 1000),
						trialEnd: new Date(retrieved.trial_end * 1000),
					}
				: {};

		await ctx.context.adapter.update<Subscription>({
			model: "subscription",
			update: {
				...trial,
				status: retrieved.status,
				...(isTerminalSubscriptionStatus(retrieved.status)
					? { stripeSubscriptionId: retrieved.id }
					: {}),
				updatedAt: new Date(),
				cancelAtPeriodEnd: retrieved.cancel_at_period_end,
				cancelAt: retrieved.cancel_at
					? new Date(retrieved.cancel_at * 1000)
					: null,
				canceledAt: retrieved.canceled_at
					? new Date(retrieved.canceled_at * 1000)
					: null,
				endedAt: retrieved.ended_at
					? new Date(retrieved.ended_at * 1000)
					: null,
				...(retrieved.status === "canceled" ? { stripeScheduleId: null } : {}),
			},
			where: [{ field: "id", value: row.id }],
		});
	} catch (e: unknown) {
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(e)}`,
		);
	}
}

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
		const stripeCustomerId = getStripeId(stripeSubscriptionCreated.customer);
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
		let existingSubscription = await ctx.context.adapter.findOne<Subscription>({
			model: "subscription",
			where: [
				{
					field: "stripeSubscriptionId",
					value: stripeSubscriptionCreated.id,
				},
			],
		});
		if (!existingSubscription && subscriptionId) {
			const byMetadataId = await ctx.context.adapter.findOne<Subscription>({
				model: "subscription",
				where: [{ field: "id", value: subscriptionId }],
			});
			if (
				byMetadataId &&
				byMetadataId.stripeCustomerId &&
				byMetadataId.stripeCustomerId === stripeCustomerId
			) {
				existingSubscription = byMetadataId;
			}
		}
		if (existingSubscription) {
			ctx.context.logger.info(
				`Stripe webhook: Subscription already exists in database (id: ${existingSubscription.id}), skipping creation`,
			);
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
	}
}

export async function onSubscriptionUpdated(
	ctx: GenericEndpointContext,
	options: StripeOptions,
	event: Stripe.Event,
) {
	if (!options.subscription?.enabled) {
		return;
	}
	const snapshot = event.data.object as Stripe.Subscription;

	let subscription: Subscription | null;
	try {
		subscription = await findSubscriptionForWebhook(ctx, snapshot);
	} catch (error: unknown) {
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(error)}`,
		);
		return;
	}
	if (!subscription) {
		return;
	}

	// Let transient Stripe API errors propagate so the webhook returns non-2xx
	// and Stripe retries delivery instead of silently dropping the update.
	const canonical = await retrieveCanonicalSubscription(
		ctx,
		options,
		snapshot.id,
	);
	if (canonical.status !== "ok") {
		return;
	}

	try {
		const stripeSubscriptionUpdated = canonical.subscription;

		const canonicalCustomerId = getStripeId(stripeSubscriptionUpdated.customer);
		if (
			canonicalCustomerId &&
			subscription.stripeCustomerId &&
			subscription.stripeCustomerId !== canonicalCustomerId
		) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${stripeSubscriptionUpdated.id} customer mismatch`,
			);
			return;
		}

		// Terminal states in Stripe (`canceled`, `incomplete_expired`) cannot revert
		// to non-terminal states; guard against concurrent retrieve/delete races.
		if (
			subscription.stripeSubscriptionId === stripeSubscriptionUpdated.id &&
			isTerminalSubscriptionStatus(subscription.status) &&
			!isTerminalSubscriptionStatus(stripeSubscriptionUpdated.status)
		) {
			return;
		}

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

		const updateData = {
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
			...(canonicalCustomerId && !subscription.stripeCustomerId
				? { stripeCustomerId: canonicalCustomerId }
				: {}),
			billingInterval: subscriptionItem.price.recurring?.interval,
			stripeScheduleId:
				stripeSubscriptionUpdated.status === "canceled"
					? null
					: (getStripeId(stripeSubscriptionUpdated.schedule) ?? null),
		};

		const statusGuardWhere = !isTerminalSubscriptionStatus(
			stripeSubscriptionUpdated.status,
		)
			? [
					{
						field: "status",
						operator: "not_in" as const,
						value: ["canceled", "incomplete_expired"],
					},
				]
			: [];

		// Guard the write atomically against both concurrent rebinding to another
		// Stripe subscription and concurrent transitions into a terminal status.
		let updatedCount = await ctx.context.adapter.updateMany({
			model: "subscription",
			update: updateData,
			where: [
				{
					field: "id",
					value: subscription.id,
				},
				{
					field: "stripeSubscriptionId",
					value: subscription.stripeSubscriptionId ?? null,
				},
				...statusGuardWhere,
			],
		});
		// If the row was unbound when read and checkout concurrently bound it to
		// this same Stripe subscription, apply the update against that binding.
		if (updatedCount === 0 && !subscription.stripeSubscriptionId) {
			updatedCount = await ctx.context.adapter.updateMany({
				model: "subscription",
				update: updateData,
				where: [
					{
						field: "id",
						value: subscription.id,
					},
					{
						field: "stripeSubscriptionId",
						value: stripeSubscriptionUpdated.id,
					},
					...statusGuardWhere,
				],
			});
		}
		if (updatedCount === 0) {
			ctx.context.logger.warn(
				`Stripe webhook warning: Subscription ${subscription.id} was deleted, rebound, or became terminal concurrently, skipping callbacks`,
			);
			return;
		}
		// Build the callback row directly from what updateMany just committed so a
		// subsequent concurrent write cannot mix states in callbacks.
		const subscriptionUpdated = {
			...subscription,
			...updateData,
		} as Subscription;

		const isNewCancellation =
			stripeSubscriptionUpdated.status === "active" &&
			isStripePendingCancel(stripeSubscriptionUpdated) &&
			!isPendingCancel(subscription);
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
				subscription.status === "trialing" &&
				plan.freeTrial?.onTrialEnd
			) {
				await plan.freeTrial.onTrialEnd(
					{ subscription: subscriptionUpdated },
					ctx,
				);
			}
			if (
				stripeSubscriptionUpdated.status === "incomplete_expired" &&
				subscription.status === "trialing" &&
				plan.freeTrial?.onTrialExpired
			) {
				await plan.freeTrial.onTrialExpired(subscriptionUpdated, ctx);
			}
		}
	} catch (error: unknown) {
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(error)}`,
		);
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
		const subscription = await findSubscriptionForWebhook(
			ctx,
			stripeSubscriptionDeleted,
		);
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
						stripeSubscriptionId: stripeSubscriptionDeleted.id,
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
				ctx.context.logger.warn(
					`Stripe webhook warning: Subscription ${subscription.id} update returned no row (likely deleted concurrently), skipping callbacks`,
				);
				return;
			}
			await options.subscription.onSubscriptionDeleted?.({
				event,
				stripeSubscription: stripeSubscriptionDeleted,
				subscription: subscriptionUpdated,
			});
		}
	} catch (error: unknown) {
		ctx.context.logger.error(
			`Stripe webhook failed. Error: ${getErrorMessage(error)}`,
		);
	}
}
