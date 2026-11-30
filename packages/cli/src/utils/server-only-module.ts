import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
 * The stub is a real file rather than a `data:` URL so that a CommonJS
 * dependency of the config can `require("server-only")` too.
 *
 * @see https://www.npmjs.com/package/server-only
 */
let serverOnlyStubPath: string | undefined;

function getServerOnlyStubPath() {
	if (!serverOnlyStubPath) {
		const dir = mkdtempSync(path.join(os.tmpdir(), "better-auth-cli-"));
		serverOnlyStubPath = path.join(dir, "server-only.cjs");
		writeFileSync(serverOnlyStubPath, "module.exports = {};\n");
		process.once("exit", () => {
			rmSync(dir, { recursive: true, force: true });
		});
	}
	return serverOnlyStubPath;
}

export function addServerOnlyModule(aliases: Record<string, string>) {
	if (!aliases["server-only"]) {
		aliases["server-only"] = getServerOnlyStubPath();
	}
}
