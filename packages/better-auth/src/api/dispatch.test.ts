import type { BetterAuthOptions } from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { assert, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { shimContext } from "../utils/shim";
import { dispatchAuthEndpoint } from "./dispatch";

it("shares the session set on a copied endpoint context with the dispatch after-hook", async () => {
	const afterHook = vi.fn();
	const options: BetterAuthOptions = {
		hooks: {
			after: createAuthMiddleware(async (ctx) => {
				if (ctx.path === "/session-probe") {
					afterHook(ctx.context.newSession?.session.id);
				}
			}),
		},
	};
	const { auth, signInWithTestUser } = await getTestInstance(options);
	const { headers } = await signInWithTestUser();
	const session = await auth.api.getSession({ headers });
	assert.isNotNull(session);

	const { probe } = shimContext(
		{
			probe: createAuthEndpoint(
				"/session-probe",
				{ method: "GET" },
				async (ctx) => {
					ctx.context.setNewSession(session);
					return ctx.context.newSession?.session.id;
				},
			),
		},
		{},
	);
	const result = await dispatchAuthEndpoint(probe, {
		context: await auth.$context,
	});
	expect(result).toBe(session.session.id);
	expect(afterHook).toHaveBeenCalledExactlyOnceWith(session.session.id);
});
