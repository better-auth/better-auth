import type { BetterAuthOptions } from "@better-auth/core";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";

/**
 * Best-effort rollback for callers that create a prerequisite row before a
 * required account write on adapters without real transactions (`transaction:
 * false` or custom adapters without `adapterConfig`).
 */
export async function cleanupRecordWithoutTransaction(
	adapter: DBAdapter<BetterAuthOptions>,
	model: string,
	id: string,
): Promise<void> {
	if (adapter.options?.adapterConfig?.transaction) {
		return;
	}
	await (await getCurrentAdapter(adapter))
		.delete({
			model,
			where: [{ field: "id", value: id }],
		})
		.catch(() => {});
}
