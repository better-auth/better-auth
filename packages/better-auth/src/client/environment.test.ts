// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllGlobals();
});

it("reads injected configuration without treating browser globals as environment variables", async () => {
	const { env } = await import("@better-auth/core/env");
	vi.stubGlobal("process", undefined);
	vi.stubGlobal("APP_LABEL", "ambient");
	expect(env.APP_LABEL).toBeUndefined();

	vi.stubGlobal("__env__", {
		APP_LABEL: "configured",
		APP_ELEMENT: document.createElement("span"),
	});
	expect(env.APP_LABEL).toBe("configured");
	expect(env.APP_ELEMENT).toBeUndefined();
});
