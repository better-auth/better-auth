import type { AuthContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { API_KEY_ERROR_CODES as ERROR_CODES } from "../error-codes";

export function deleteAllExpiredApiKeysEndpoint({
	deleteExpiredApiKeys,
}: {
	deleteExpiredApiKeys(ctx: AuthContext): Promise<void>;
}) {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
		},
		async (ctx) => {
			try {
				await deleteExpiredApiKeys(ctx.context);
			} catch (error) {
				ctx.context.logger.error("Failed to delete expired API keys:", error);
				return ctx.json({
					success: false,
					error: {
						code: ERROR_CODES.FAILED_TO_DELETE_EXPIRED_API_KEYS.code,
						message: ERROR_CODES.FAILED_TO_DELETE_EXPIRED_API_KEYS.message,
					},
				});
			}

			return ctx.json({ success: true, error: null });
		},
	);
}
