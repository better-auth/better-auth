import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { InternalLogger } from "@better-auth/core/env";
import { API_KEY_TABLE_NAME } from "./constants";
import type { ApiKey } from "./types";

export interface ExpiredApiKeyCleanupContext {
	adapter: Pick<DBAdapter, "deleteMany">;
	logger: Pick<InternalLogger, "error">;
}

const lastCheckedByAdapter = new WeakMap<object, Date>();

export async function deleteAllExpiredApiKeys(
	ctx: ExpiredApiKeyCleanupContext,
	byPassLastCheckTime = false,
): Promise<void> {
	const lastChecked = lastCheckedByAdapter.get(ctx.adapter);
	if (lastChecked && !byPassLastCheckTime) {
		const now = new Date();
		const diff = now.getTime() - lastChecked.getTime();
		if (diff < 10000) {
			return;
		}
	}
	lastCheckedByAdapter.set(ctx.adapter, new Date());
	await ctx.adapter
		.deleteMany({
			model: API_KEY_TABLE_NAME,
			where: [
				{
					field: "expiresAt" satisfies keyof ApiKey,
					operator: "lt",
					value: new Date(),
				},
				{
					field: "expiresAt",
					operator: "ne",
					value: null,
				},
			],
		})
		.catch((error) => {
			ctx.logger.error(`Failed to delete expired API keys:`, error);
		});
}
