import { defineConfig } from "vitest/config";

/**
 * Shuffled with a fixed seed so CI fails if the adapter test kit's tests stop
 * running in file order. Without the kit's opt-out, this seed fails dozens of them.
 *
 * @see https://github.com/better-auth/better-auth/issues/13111
 */
export default defineConfig({
	test: {
		sequence: {
			shuffle: true,
			seed: 4,
		},
	},
});
