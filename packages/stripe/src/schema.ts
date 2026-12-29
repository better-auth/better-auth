import type { BetterAuthPluginDBSchema } from "@better-auth/core/db";
import { mergeSchema } from "better-auth/db";
import type { StripeOptions } from "./types";
import { isUserCustomerEnabled } from "./utils";

export const subscriptions = {
	subscription: {
		fields: {
			plan: {
				type: "string",
				required: true,
			},
			referenceId: {
				type: "string",
				required: true,
				input: false,
			},
			stripeCustomerId: {
				type: "string",
				required: false,
				input: false,
			},
			stripeSubscriptionId: {
				type: "string",
				required: false,
				input: false,
			},
			status: {
				type: "string",
				defaultValue: "incomplete",
				input: false,
			},
			periodStart: {
				type: "date",
				required: false,
			},
			periodEnd: {
				type: "date",
				required: false,
			},
			trialStart: {
				type: "date",
				required: false,
			},
			trialEnd: {
				type: "date",
				required: false,
			},
			cancelAtPeriodEnd: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			cancelAt: {
				type: "date",
				required: false,
			},
			canceledAt: {
				type: "date",
				required: false,
			},
			endedAt: {
				type: "date",
				required: false,
			},
			seats: {
				type: "number",
				required: false,
			},
			billingInterval: {
				type: "string",
				required: false,
			},
			stripeScheduleId: {
				type: "string",
				required: false,
				input: false,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema;

export const user = {
	user: {
		fields: {
			stripeCustomerId: {
				type: "string",
				required: false,
				input: false,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema;

export const organization = {
	organization: {
		fields: {
			stripeCustomerId: {
				type: "string",
				required: false,
				input: false,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema;

type GetSchemaResult<O extends StripeOptions> = (O["user"] extends {
	enabled: false;
}
	? {}
	: typeof user) &
	(O["subscription"] extends { enabled: true } ? typeof subscriptions : {}) &
	(O["organization"] extends { enabled: true } ? typeof organization : {});

export const getSchema = <O extends StripeOptions>(
	options: O,
): GetSchemaResult<O> => {
	let baseSchema: BetterAuthPluginDBSchema = {};

	if (options.subscription?.enabled) {
		baseSchema = {
			...subscriptions,
		};
	}

	if (isUserCustomerEnabled(options)) {
		baseSchema = {
			...baseSchema,
			...user,
		};
	}

	if (options.organization?.enabled) {
		baseSchema = {
			...baseSchema,
			...organization,
		};
	}

	if (
		options.schema &&
		!options.subscription?.enabled &&
		"subscription" in options.schema
	) {
		const { subscription: _subscription, ...restSchema } = options.schema;
		return mergeSchema(baseSchema, restSchema) as GetSchemaResult<O>;
	}

	return mergeSchema(baseSchema, options.schema) as GetSchemaResult<O>;
};
