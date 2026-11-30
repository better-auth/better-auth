import { fileURLToPath } from "node:url";

/**
 * `server-only` (used by Next.js and other React Server Components setups)
 * throws when it is imported outside the `react-server` export condition. The
 * CLI loads `auth.ts` with jiti in plain Node, so a config that imports it
 * could not be read. Users had to delete the import, run the CLI, and add it
 * back.
 *
 * The CLI only reads the config, it never bundles it for a client, so the
 * guard has nothing to protect here. The import is aliased to an empty module,
 * which is what the package itself resolves to under `react-server`.
 *
 * The stub is a file shipped with the CLI rather than a `data:` URL so that a
 * CommonJS dependency of the config can `require("server-only")` too. It sits
 * next to this module in `src` and next to the bundle in `dist`.
 *
 * @see https://www.npmjs.com/package/server-only
 */
const SERVER_ONLY_STUB_PATH = fileURLToPath(
	new URL("./server-only-stub.cjs", import.meta.url),
);

export function addServerOnlyModule(aliases: Record<string, string>) {
	if (!aliases["server-only"]) {
		aliases["server-only"] = SERVER_ONLY_STUB_PATH;
	}
}
