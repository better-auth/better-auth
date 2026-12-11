import { runWithEndpointContext } from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import type { BetterAuthPlugin, User } from "better-auth";
import type { Organization } from "better-auth/plugins/organization";
import { defu } from "defu";
import type Stripe from "stripe";
import { STRIPE_ERROR_CODES } from "./error-codes";
import { customerMetadata } from "./metadata";
import {
	cancelSubscription,
	createBillingPortal,
	listActiveSubscriptions,
	restoreSubscription,
	stripeWebhook,
	subscriptionSuccess,
	upgradeSubscription,
} from "./routes";
import { getSchema } from "./schema";
import type { StripeOptions, StripePlan, WithStripeCustomerId } from "./types";
import {
	escapeStripeSearchValue,
	findActiveOrTrialingSubscription,
	getPlans,
	isActiveOrTrialing,
} from "./utils";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		stripe: {
			creator: typeof stripe;
		};
	}
}

export const stripe = <O extends StripeOptions>(options: O) => {
	const client = options.stripeClient;
	const internalCustomerLinkWrites = new Map<string, number>();

	const subscriptionEndpoints = {
		upgradeSubscription: upgradeSubscription(options),
		cancelSubscription: cancelSubscription(options),
		restoreSubscription: restoreSubscription(options),
		listActiveSubscriptions: listActiveSubscriptions(options),
		subscriptionSuccess: subscriptionSuccess(options),
		createBillingPortal: createBillingPortal(options),
	};

	return {
		id: "stripe",
		version: PACKAGE_VERSION,
		endpoints: {
			stripeWebhook: stripeWebhook(options),
			...((options.subscription?.enabled
				? subscriptionEndpoints
				: {}) as O["subscription"] extends {
				enabled: true;
			}
				? typeof subscriptionEndpoints
				: {}),
		},
		init(ctx) {
			// Validate: seatPriceId requires organization to be enabled
			if (options.subscription?.enabled && !options.organization?.enabled) {
				const warnIfSeatPricing = (plans: StripePlan[]) => {
					if (plans.some((p) => p.seatPriceId)) {
						ctx.logger.error(
							"seatPriceId is configured on a plan but stripe organization option is not enabled. " +
								"Seat-based billing requires `organization: { enabled: true }` in stripe plugin options.",
						);
					}
				};
				const { plans } = options.subscription;
				if (typeof plans === "function") {
					void Promise.resolve(plans())
						.then(warnIfSeatPricing)
						.catch((e: any) => {
							ctx.logger.error(
								`Failed to resolve plans for seat pricing validation: ${e.message}`,
							);
						});
				} else {
					warnIfSeatPricing(plans);
				}
			}

			if (options.organization?.enabled) {
				const orgPlugin = ctx.getPlugin("organization");
				if (!orgPlugin) {
					ctx.logger.error(`Organization plugin not found`);
					return;
				}

				const existingHooks = orgPlugin.options.organizationHooks ?? {};

				/**
				 * Sync organization name to Stripe customer
				 */
				const afterUpdateStripeOrg = async (data: {
					organization: (Organization & WithStripeCustomerId) | null;
					user: User;
				}) => {
					const { organization } = data;
					if (!organization?.stripeCustomerId) return;

					try {
						const stripeCustomer = await client.customers.retrieve(
							organization.stripeCustomerId,
						);

						if (stripeCustomer.deleted) {
							ctx.logger.warn(
								`Stripe customer ${organization.stripeCustomerId} was deleted`,
							);
							return;
						}

						// Update Stripe customer if name changed
						if (organization.name !== stripeCustomer.name) {
							await client.customers.update(organization.stripeCustomerId, {
								name: organization.name,
							});
							ctx.logger.info(
								`Synced organization name to Stripe: "${stripeCustomer.name}" → "${organization.name}"`,
							);
						}
					} catch (e: any) {
						ctx.logger.error(
							`Failed to sync organization to Stripe: ${e.message}`,
						);
					}
				};

				/**
				 * Block deletion if organization has active subscriptions
				 */
				const beforeDeleteStripeOrg = async (data: {
					organization: Organization & WithStripeCustomerId;
					user: User;
				}) => {
					const { organization } = data;
					if (!organization.stripeCustomerId) return;

					try {
						// Auto-paginate across every subscription so an active one on
						// any page blocks deletion, then stop at the first match.
						for await (const sub of client.subscriptions.list({
							customer: organization.stripeCustomerId,
							status: "all",
							limit: 100,
						})) {
							if (
								sub.status !== "canceled" &&
								sub.status !== "incomplete" &&
								sub.status !== "incomplete_expired"
							) {
								throw APIError.from(
									"BAD_REQUEST",
									STRIPE_ERROR_CODES.ORGANIZATION_HAS_ACTIVE_SUBSCRIPTION,
								);
							}
						}
					} catch (error: any) {
						if (isAPIError(error)) {
							throw error;
						}
						ctx.logger.error(
							`Failed to check organization subscriptions: ${error.message}`,
						);
						throw error;
					}
				};

				/**
				 * Sync seat quantity to Stripe when organization members change.
				 * quantity = memberCount; Stripe graduated pricing handles free tiers.
				 */
				const syncSeatsAfterMemberChange = async (data: {
					organization: Organization & WithStripeCustomerId;
				}) => {
					if (
						!options.subscription?.enabled ||
						!data.organization?.stripeCustomerId
					) {
						return;
					}

					try {
						const memberCount = await ctx.adapter.count({
							model: "member",
							where: [
								{
									field: "organizationId",
									value: data.organization.id,
								},
							],
						});

						const plans = await getPlans(options.subscription);
						const seatPlans = plans.filter((p) => p.seatPriceId);
						if (seatPlans.length === 0) return;

						const seatPlanNames = new Set(
							seatPlans.map((p) => p.name.toLowerCase()),
						);
						// Canceled subscriptions remain in the organization's history.
						// Select a current subscription before checking its seat plan.
						const dbSub = await findActiveOrTrialingSubscription(
							ctx.adapter,
							data.organization.id,
						);
						if (
							!dbSub?.stripeSubscriptionId ||
							!isActiveOrTrialing(dbSub) ||
							!seatPlanNames.has(dbSub.plan)
						) {
							return;
						}

						const plan = seatPlans.find(
							(p) => p.name.toLowerCase() === dbSub.plan,
						)!;
						const { seatPriceId } = plan;

						const stripeSub = await client.subscriptions.retrieve(
							dbSub.stripeSubscriptionId,
						);
						if (!isActiveOrTrialing(stripeSub)) return;

						const seatItem = stripeSub.items.data.find(
							(item) => item.price.id === seatPriceId,
						);

						// Skip if no change needed
						if (seatItem?.quantity === memberCount) return;

						const items = seatItem
							? [{ id: seatItem.id, quantity: memberCount }]
							: [{ price: seatPriceId, quantity: memberCount }];

						await client.subscriptions.update(stripeSub.id, {
							items,
							proration_behavior: plan.prorationBehavior ?? "create_prorations",
						});
						await ctx.adapter.update({
							model: "subscription",
							update: { seats: memberCount },
							where: [{ field: "id", value: dbSub.id }],
						});
					} catch (e: any) {
						ctx.logger.error(`Failed to sync seats to Stripe: ${e.message}`);
					}
				};

				orgPlugin.options.organizationHooks = {
					...existingHooks,
					afterUpdateOrganization: existingHooks.afterUpdateOrganization
						? async (data) => {
								await existingHooks.afterUpdateOrganization!(data);
								await afterUpdateStripeOrg(data);
							}
						: afterUpdateStripeOrg,
					beforeDeleteOrganization: existingHooks.beforeDeleteOrganization
						? async (data, ctx) => {
								await existingHooks.beforeDeleteOrganization!(data, ctx);
								await beforeDeleteStripeOrg(data);
							}
						: beforeDeleteStripeOrg,
					afterAddMember: existingHooks.afterAddMember
						? async (data) => {
								await existingHooks.afterAddMember!(data);
								await syncSeatsAfterMemberChange(data);
							}
						: syncSeatsAfterMemberChange,
					afterRemoveMember: existingHooks.afterRemoveMember
						? async (data) => {
								await existingHooks.afterRemoveMember!(data);
								await syncSeatsAfterMemberChange(data);
							}
						: syncSeatsAfterMemberChange,
					afterAcceptInvitation: existingHooks.afterAcceptInvitation
						? async (data) => {
								await existingHooks.afterAcceptInvitation!(data);
								await syncSeatsAfterMemberChange(data);
							}
						: syncSeatsAfterMemberChange,
				};
			}

			return {
				options: {
					databaseHooks: {
						user: {
							create: {
								async after(user: User & WithStripeCustomerId, ctx) {
									if (
										!ctx ||
										!options.createCustomerOnSignUp ||
										user.stripeCustomerId // Skip if user already has a Stripe customer ID
									) {
										return;
									}

									await ctx.context.runInBackgroundOrAwait(
										runWithEndpointContext(ctx, async () => {
											try {
												// Check if user customer already exists in Stripe by email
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
															customer.metadata?.[
																customerMetadata.keys.customerType
															] !== "organization"
														) {
															stripeCustomer = customer;
															break;
														}
													}
												}

												// Reuse a customer matched by email only when the email is
												// verified and it is not already associated with a
												// different user. Otherwise create a new one.
												if (stripeCustomer) {
													const ownerId = customerMetadata.get(
														stripeCustomer.metadata,
													).userId;
													const ownedByOther = !!ownerId && ownerId !== user.id;
													if (ownedByOther || !user.emailVerified) {
														stripeCustomer = undefined;
													}
												}

												const hasLinkedCustomer = async () => {
													const latestUser =
														(await ctx.context.internalAdapter.findUserById(
															user.id,
														)) as (User & WithStripeCustomerId) | null;
													return Boolean(latestUser?.stripeCustomerId);
												};

												const linkCustomerId = async (
													customerId: string,
													syncedEmail: string,
												) => {
													const updated = await ctx.context.adapter.updateMany({
														model: "user",
														where: [
															{ field: "id", value: user.id },
															{ field: "stripeCustomerId", value: null },
														],
														update: {
															stripeCustomerId: customerId,
														},
													});
													if (updated === 0) {
														return false;
													}
													// Refresh secondary-storage sessions and run other
													// user.update hooks without re-triggering Stripe's
													// own customers.retrieve sync when the email already
													// matches the linked Stripe customer.
													const linkKey = `${user.id}:${customerId}:${syncedEmail}`;
													internalCustomerLinkWrites.set(
														linkKey,
														(internalCustomerLinkWrites.get(linkKey) ?? 0) + 1,
													);
													try {
														await ctx.context.internalAdapter.updateUser(
															user.id,
															{
																stripeCustomerId: customerId,
															},
														);
													} finally {
														const nextCount =
															(internalCustomerLinkWrites.get(linkKey) ?? 1) -
															1;
														if (nextCount <= 0) {
															internalCustomerLinkWrites.delete(linkKey);
														} else {
															internalCustomerLinkWrites.set(
																linkKey,
																nextCount,
															);
														}
													}
													return true;
												};

												// If user customer exists, link it to prevent duplicate creation
												if (stripeCustomer) {
													const linked = await linkCustomerId(
														stripeCustomer.id,
														stripeCustomer.email ?? user.email,
													);
													if (!linked) return;
													await options.onCustomerCreate?.(
														{
															stripeCustomer,
															user: {
																...user,
																stripeCustomerId: stripeCustomer.id,
															},
														},
														ctx,
													);
													ctx.context.logger.info(
														`Linked existing Stripe customer ${stripeCustomer.id} to user ${user.id}`,
													);
													return;
												}

												if (await hasLinkedCustomer()) {
													return;
												}

												// Create new Stripe customer
												let extraCreateParams: Partial<Stripe.CustomerCreateParams> =
													{};
												if (options.getCustomerCreateParams) {
													extraCreateParams =
														await options.getCustomerCreateParams(user, ctx);
												}

												const params = defu(
													{
														email: user.email,
														name: user.name,
														metadata: customerMetadata.set(
															{
																userId: user.id,
																customerType: "user",
															},
															extraCreateParams?.metadata,
														),
													},
													extraCreateParams,
												);
												stripeCustomer = await client.customers.create(params);
												const linked = await linkCustomerId(
													stripeCustomer.id,
													stripeCustomer.email ?? user.email,
												);
												if (!linked) {
													const latestUser =
														(await ctx.context.internalAdapter.findUserById(
															user.id,
														)) as (User & WithStripeCustomerId) | null;
													if (
														latestUser?.stripeCustomerId &&
														latestUser.stripeCustomerId !== stripeCustomer.id
													) {
														await client.customers
															.del?.(stripeCustomer.id)
															.catch(() => {});
													}
													return;
												}
												await options.onCustomerCreate?.(
													{
														stripeCustomer,
														user: {
															...user,
															stripeCustomerId: stripeCustomer.id,
														},
													},
													ctx,
												);
												ctx.context.logger.info(
													`Created new Stripe customer ${stripeCustomer.id} for user ${user.id}`,
												);
											} catch (e: any) {
												ctx.context.logger.error(
													`Failed to create or link Stripe customer: ${e.message}`,
													e,
												);
											}
										}),
									);
								},
							},
							update: {
								async after(user: User & WithStripeCustomerId, ctx) {
									if (
										!ctx ||
										!user.stripeCustomerId // Only proceed if user has a Stripe customer ID
									)
										return;

									if (
										(internalCustomerLinkWrites.get(
											`${user.id}:${user.stripeCustomerId}:${user.email}`,
										) ?? 0) > 0
									) {
										return;
									}

									try {
										// Get the user from the database to check if email actually changed
										// The 'user' parameter here is the freshly updated user
										// We need to check if the Stripe customer's email matches
										const stripeCustomer = await client.customers.retrieve(
											user.stripeCustomerId,
										);

										// Check if customer was deleted
										if (stripeCustomer.deleted) {
											ctx.context.logger.warn(
												`Stripe customer ${user.stripeCustomerId} was deleted, cannot update email`,
											);
											return;
										}

										// If Stripe customer email doesn't match the user's current email, update it
										if (stripeCustomer.email !== user.email) {
											await client.customers.update(user.stripeCustomerId, {
												email: user.email,
											});
											ctx.context.logger.info(
												`Updated Stripe customer email from ${stripeCustomer.email} to ${user.email}`,
											);
										}
									} catch (e: any) {
										// Ignore errors - this is a best-effort sync
										// Email might have been deleted or Stripe customer might not exist
										ctx.context.logger.error(
											`Failed to sync email to Stripe customer: ${e.message}`,
											e,
										);
									}
								},
							},
						},
					},
				},
			};
		},
		schema: getSchema(options),
		options: options as NoInfer<O>,
		$ERROR_CODES: STRIPE_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};

export type StripePlugin<O extends StripeOptions> = ReturnType<
	typeof stripe<O>
>;

export type * from "./types";
