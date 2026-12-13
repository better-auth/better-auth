import type { AuthContext } from "@better-auth/core";
import { env } from "@better-auth/core/env";
import { APIError } from "@better-auth/core/error";
import { isLoopbackHost } from "@better-auth/core/utils/host";

export function assertCredentialLinkAuthority(ctx: AuthContext): void {
	if (
		ctx.baseURLSource === "inferred" &&
		env.NODE_ENV === "production" &&
		(!ctx.baseURL || !isLoopbackHost(new URL(ctx.baseURL).hostname))
	) {
		const message =
			"Configure baseURL or allowedHosts to send credential links in production.";
		ctx.logger.error(message);
		throw APIError.fromStatus("INTERNAL_SERVER_ERROR", { message });
	}
}
