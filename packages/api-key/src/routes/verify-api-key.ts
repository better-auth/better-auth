import type { AuthContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import * as z from "zod";
import type { PredefinedApiKeyOptions } from "../config";
import type { apiKeySchema } from "../schema";
import { validateApiKey, verifyApiKeyCore } from "../verify-core";

export { validateApiKey };

const verifyApiKeyBodySchema = z.object({
	configId: z
		.string()
		.meta({
			description:
				"Configuration ID to scope verification to. When omitted, the key is validated against its own configuration.",
		})
		.optional(),
	key: z.string().meta({
		description: "The key to verify",
	}),
	permissions: z
		.record(z.string(), z.array(z.string()))
		.meta({
			description: "The permissions to verify.",
		})
		.optional(),
});

export function verifyApiKey({
	configurations,
	deleteAllExpiredApiKeys,
}: {
	configurations: PredefinedApiKeyOptions[];
	schema: ReturnType<typeof apiKeySchema>;
	deleteAllExpiredApiKeys(
		ctx: AuthContext,
		byPassLastCheckTime?: boolean | undefined,
	): Promise<void>;
}) {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: verifyApiKeyBodySchema,
		},
		async (ctx) => {
			const result = await verifyApiKeyCore({
				key: ctx.body.key,
				configId: ctx.body.configId,
				permissions: ctx.body.permissions,
				configurations,
				ctx,
				deleteExpiredKeys: (cleanupCtx, byPassLastCheckTime) =>
					deleteAllExpiredApiKeys(
						{
							...ctx.context,
							adapter: cleanupCtx.adapter as AuthContext["adapter"],
							logger: cleanupCtx.logger as AuthContext["logger"],
						},
						byPassLastCheckTime,
					),
			});

			return ctx.json(result);
		},
	);
}
