import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcp } from "../src/commands/mcp";

vi.mock(import("node:child_process"), () => ({
	execSync: vi.fn(),
}));

vi.mock(import("node:os"), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		homedir: vi.fn(() => actual.homedir()),
	};
});

describe("mcp: failed setup", () => {
	let dir: string;

	function logged() {
		return vi.mocked(console.log).mock.calls.flat().join("\n");
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "ba-mcp-"));
		vi.spyOn(process, "cwd").mockReturnValue(dir);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
		process.exitCode = undefined;
	});

	it.each(["--cursor", "--codex", "--claude-code"])(
		"%s exits 1 when the client command fails",
		async (option) => {
			vi.mocked(execSync).mockImplementation(() => {
				throw new Error("command failed");
			});

			await mcp.parseAsync(["node", "mcp", option]);

			expect(process.exitCode).toBe(1);
			expect(logged()).not.toContain("Next Steps");
		},
	);

	it.each([
		["--open-code", "opencode.json"],
		["--manual", "mcp.json"],
	])("%s exits 1 when %s cannot be read", async (option, file) => {
		fs.writeFileSync(path.join(dir, file), "not json");

		await mcp.parseAsync(["node", "mcp", option]);

		expect(process.exitCode).toBe(1);
		expect(logged()).not.toContain("Next Steps");
		expect(fs.readFileSync(path.join(dir, file), "utf-8")).toBe("not json");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13642
 */
describe("mcp: --rovo", () => {
	let dir: string;

	function logged() {
		return vi.mocked(console.log).mock.calls.flat().join("\n");
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "ba-mcp-rovo-"));
		vi.mocked(os.homedir).mockReturnValue(dir);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
		process.exitCode = undefined;
		vi.restoreAllMocks();
	});

	it("creates ~/.rovo/mcp.json when it does not exist", async () => {
		await mcp.parseAsync(["node", "mcp", "--rovo"]);

		const configPath = path.join(dir, ".rovo", "mcp.json");
		expect(process.exitCode).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
			mcpServers: {
				"better-auth": {
					url: "https://mcp.better-auth.com/mcp",
					transport: "http",
				},
			},
		});
		expect(logged()).toContain("Next Steps");
	});

	it("merges into existing ~/.rovo/mcp.json without overwriting other servers", async () => {
		const configPath = path.join(dir, ".rovo", "mcp.json");
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				mcpServers: {
					other: {
						url: "https://example.com/mcp",
						transport: "http",
					},
				},
				customKey: true,
			}),
		);

		await mcp.parseAsync(["node", "mcp", "--rovo"]);

		expect(process.exitCode).toBeUndefined();
		expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
			mcpServers: {
				other: {
					url: "https://example.com/mcp",
					transport: "http",
				},
				"better-auth": {
					url: "https://mcp.better-auth.com/mcp",
					transport: "http",
				},
			},
			customKey: true,
		});
	});

	it("exits 1 and prints fallback config when ~/.rovo/mcp.json cannot be parsed", async () => {
		const configPath = path.join(dir, ".rovo", "mcp.json");
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(configPath, "not json");

		await mcp.parseAsync(["node", "mcp", "--rovo"]);

		expect(process.exitCode).toBe(1);
		expect(logged()).not.toContain("Next Steps");
		expect(logged()).toContain("https://mcp.better-auth.com/mcp");
		expect(fs.readFileSync(configPath, "utf-8")).toBe("not json");
	});

	it.each([
		"[]",
		"null",
		'"string"',
		'{"mcpServers":[]}',
		'{"mcpServers":"invalid"}',
		'{"mcpServers":null}',
	])(
		"exits 1 without overwriting when ~/.rovo/mcp.json has malformed structure (%s)",
		async (malformed) => {
			const configPath = path.join(dir, ".rovo", "mcp.json");
			fs.mkdirSync(path.dirname(configPath), { recursive: true });
			fs.writeFileSync(configPath, malformed);

			await mcp.parseAsync(["node", "mcp", "--rovo"]);

			expect(process.exitCode).toBe(1);
			expect(logged()).not.toContain("Next Steps");
			expect(logged()).toContain("https://mcp.better-auth.com/mcp");
			expect(fs.readFileSync(configPath, "utf-8")).toBe(malformed);
		},
	);

	it("updates the target file when ~/.rovo/mcp.json is a symlink", async () => {
		const targetPath = path.join(dir, "dotfiles-mcp.json");
		const configPath = path.join(dir, ".rovo", "mcp.json");
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			targetPath,
			JSON.stringify({
				mcpServers: {
					other: { url: "https://example.com/mcp", transport: "http" },
				},
			}),
		);
		try {
			fs.symlinkSync(targetPath, configPath);
		} catch (error) {
			if (
				process.platform === "win32" &&
				error instanceof Error &&
				"code" in error &&
				error.code === "EPERM"
			) {
				return;
			}
			throw error;
		}

		await mcp.parseAsync(["node", "mcp", "--rovo"]);

		expect(process.exitCode).toBeUndefined();
		expect(fs.lstatSync(configPath).isSymbolicLink()).toBe(true);
		expect(JSON.parse(fs.readFileSync(targetPath, "utf-8"))).toEqual({
			mcpServers: {
				other: { url: "https://example.com/mcp", transport: "http" },
				"better-auth": {
					url: "https://mcp.better-auth.com/mcp",
					transport: "http",
				},
			},
		});
	});

	it.skipIf(process.platform === "win32")(
		"preserves restrictive permissions on existing ~/.rovo/mcp.json",
		async () => {
			const configPath = path.join(dir, ".rovo", "mcp.json");
			fs.mkdirSync(path.dirname(configPath), { recursive: true });
			fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }), {
				mode: 0o600,
			});
			fs.chmodSync(configPath, 0o600);

			await mcp.parseAsync(["node", "mcp", "--rovo"]);

			expect(process.exitCode).toBeUndefined();
			expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
		},
	);
});
