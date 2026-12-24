import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const command = resolve(
	import.meta.dirname,
	"../src/commands/verify-changesets.ts",
);
const repositories: string[] = [];

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function write(cwd: string, file: string, content: string) {
	mkdirSync(dirname(join(cwd, file)), { recursive: true });
	writeFileSync(join(cwd, file), content);
}

function changeset(bumps: Record<string, string>, summary = "Fix a bug.") {
	const lines = Object.entries(bumps).map(
		([name, type]) => `"${name}": ${type}`,
	);
	return ["---", ...lines, "---", "", summary, ""].join("\n");
}

/**
 * A changesets workspace whose `main` holds one pending changeset, checked
 * out on a pull request branch.
 */
function createRepository() {
	const cwd = mkdtempSync(join(tmpdir(), "verify-changesets-"));
	repositories.push(cwd);
	git(cwd, "init", "--quiet", "--initial-branch=main");
	git(cwd, "config", "user.name", "Test");
	git(cwd, "config", "user.email", "test@example.com");
	git(cwd, "config", "commit.gpgsign", "false");
	write(
		cwd,
		"package.json",
		JSON.stringify({
			name: "fixture",
			private: true,
		}),
	);
	write(cwd, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
	write(
		cwd,
		"packages/pkg-a/package.json",
		JSON.stringify({
			name: "pkg-a",
			version: "1.0.0",
		}),
	);
	write(cwd, "packages/pkg-a/index.js", "export const a = 1;\n");
	write(
		cwd,
		"packages/tooling/package.json",
		JSON.stringify({
			name: "tooling",
			version: "0.0.0",
			private: true,
		}),
	);
	write(
		cwd,
		".changeset/config.json",
		JSON.stringify({
			changelog: false,
			commit: false,
			fixed: [],
			linked: [],
			access: "public",
			baseBranch: "main",
			updateInternalDependencies: "patch",
			ignore: [],
			privatePackages: false,
		}),
	);
	write(cwd, ".changeset/README.md", "# Changesets\n");
	write(cwd, ".changeset/pending-fix.md", changeset({ "pkg-a": "patch" }));
	commit(cwd, "base");
	git(cwd, "checkout", "--quiet", "-b", "pr");
	return cwd;
}

function commit(cwd: string, message: string) {
	git(cwd, "add", "--all");
	git(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
}

function changeSource(cwd: string) {
	write(cwd, "packages/pkg-a/index.js", "export const a = 2;\n");
}

function verify(cwd: string, { baseRef = "main", skipChangeset = false } = {}) {
	commit(cwd, "pull request");
	const result = spawnSync(process.execPath, [command], {
		cwd,
		encoding: "utf-8",
		env: {
			...process.env,
			GITHUB_OUTPUT: "",
			SINCE: "main",
			BASE_REF: baseRef,
			SKIP_CHANGESET: String(skipChangeset),
		},
	});
	return {
		exitCode: result.status,
		output: result.stdout + result.stderr,
	};
}

/**
 * Runs the command the way CI does: on the merge of the pull request into a
 * base that moved on, in a depth-2 clone, diffing against the first parent.
 */
function verifyMergeCommit(cwd: string) {
	commit(cwd, "pull request");
	git(cwd, "checkout", "--quiet", "main");
	write(cwd, "packages/pkg-a/base.js", "export const base = 1;\n");
	commit(cwd, "base moves on");
	git(cwd, "merge", "--quiet", "--no-ff", "--no-edit", "pr");
	const clone = mkdtempSync(join(tmpdir(), "verify-changesets-clone-"));
	repositories.push(clone);
	git(clone, "clone", "--quiet", "--depth=2", `file://${cwd}`, ".");
	const result = spawnSync(process.execPath, [command], {
		cwd: clone,
		encoding: "utf-8",
		env: {
			...process.env,
			GITHUB_OUTPUT: "",
			SINCE: "HEAD^1",
			BASE_REF: "main",
			SKIP_CHANGESET: "false",
		},
	});
	return {
		exitCode: result.status,
		output: result.stdout + result.stderr,
	};
}

afterEach(() => {
	for (const cwd of repositories.splice(0)) {
		rmSync(cwd, { recursive: true, force: true });
	}
});

// Printed by `changeset status` when changed packages have no changeset.
const missingChangeset = "no changesets were found";

describe("verify-changesets", () => {
	it("accepts a package change with an added patch changeset", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-a": "patch" }));

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("rejects a package change without a changeset", () => {
		const cwd = createRepository();
		changeSource(cwd);

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain(missingChangeset);
	});

	it("accepts a pull request that changes no package without a changeset", () => {
		const cwd = createRepository();
		write(cwd, "notes.txt", "docs only\n");

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("accepts a private package change without a changeset", () => {
		const cwd = createRepository();
		write(cwd, "packages/tooling/index.js", "export const tool = 1;\n");

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("accepts a package change without a changeset under the skip label", () => {
		const cwd = createRepository();
		changeSource(cwd);

		expect(verify(cwd, { skipChangeset: true })).toMatchObject({
			exitCode: 0,
		});
	});

	it("accepts rewording a pending changeset without a package change", () => {
		const cwd = createRepository();
		write(
			cwd,
			".changeset/pending-fix.md",
			changeset({ "pkg-a": "patch" }, "Reworded."),
		);

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("accepts renaming a pending changeset without a package change", () => {
		const cwd = createRepository();
		renameSync(
			join(cwd, ".changeset/pending-fix.md"),
			join(cwd, ".changeset/clearer-name.md"),
		);

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("reports a status failure", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/config.json", "{ not json");

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain("changeset status failed. See the log above.");
	});

	it("does not count a deleted changeset", () => {
		const cwd = createRepository();
		changeSource(cwd);
		rmSync(join(cwd, ".changeset/pending-fix.md"));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain(missingChangeset);
	});

	it("applies the patch-only policy to a renamed changeset", () => {
		const cwd = createRepository();
		renameSync(
			join(cwd, ".changeset/pending-fix.md"),
			join(cwd, ".changeset/renamed-feature.md"),
		);
		write(
			cwd,
			".changeset/renamed-feature.md",
			changeset({ "pkg-a": "minor" }),
		);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-a": "patch" }));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain(
			"::error file=.changeset/renamed-feature.md::Changeset declares a 'minor' bump",
		);
	});

	it.each(["main", "v1.6.x"])(
		"rejects a minor changeset targeting %s",
		(baseRef) => {
			const cwd = createRepository();
			changeSource(cwd);
			write(cwd, ".changeset/new-feature.md", changeset({ "pkg-a": "minor" }));

			const { exitCode, output } = verify(cwd, { baseRef });

			expect(exitCode).toBe(1);
			expect(output).toContain(
				`::error file=.changeset/new-feature.md::Changeset declares a 'minor' bump. Only 'patch' bumps are allowed on '${baseRef}'.`,
			);
		},
	);

	it("accepts a major changeset targeting next", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-feature.md", changeset({ "pkg-a": "major" }));

		expect(verify(cwd, { baseRef: "next" })).toMatchObject({ exitCode: 0 });
	});

	it("reads only the frontmatter for the bump", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(
			cwd,
			".changeset/new-fix.md",
			changeset(
				{ "pkg-a": "patch" },
				'Fix a bug.\n\n---\n"pkg-a": major\n---\n',
			),
		);

		expect(verify(cwd)).toMatchObject({ exitCode: 0 });
	});

	it("rejects malformed frontmatter", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-a": "huge" }));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain('invalid version type "huge"');
	});

	it("rejects a package that is not in the workspace", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-b": "patch" }));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain("not in the workspace");
	});

	it.each([".changeset/New-Fix.md", ".changeset/a b.md", ".changeset/*.md"])(
		"rejects the filename %s",
		(file) => {
			const cwd = createRepository();
			changeSource(cwd);
			write(cwd, file, changeset({ "pkg-a": "patch" }));

			const { exitCode, output } = verify(cwd);

			expect(exitCode).toBe(1);
			expect(output).toContain(`::error file=${file}::`);
			expect(output).toContain("has an invalid filename");
		},
	);

	it("rejects a bracket filename instead of reading the file it would glob to", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/a.md", changeset({ "pkg-a": "patch" }));
		write(cwd, ".changeset/[a].md", changeset({ "pkg-a": "minor" }));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain(
			"::error file=.changeset/[a].md::.changeset/[a].md has an invalid filename",
		);
	});

	describe("on the pull request merge commit with a depth-2 checkout", () => {
		it("rejects a minor changeset on main", () => {
			const cwd = createRepository();
			changeSource(cwd);
			write(cwd, ".changeset/new-feature.md", changeset({ "pkg-a": "minor" }));

			const { exitCode, output } = verifyMergeCommit(cwd);

			expect(exitCode).toBe(1);
			expect(output).toContain(
				"::error file=.changeset/new-feature.md::Changeset declares a 'minor' bump",
			);
		});

		it("does not count package changes that landed on the base", () => {
			const cwd = createRepository();
			write(cwd, "notes.txt", "docs only\n");

			expect(verifyMergeCommit(cwd)).toMatchObject({ exitCode: 0 });
		});
	});

	it("rejects a symlinked changeset", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, "outside.md", changeset({ "pkg-a": "patch" }));
		symlinkSync("../outside.md", join(cwd, ".changeset/linked-fix.md"));

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain(
			"::error file=.changeset/linked-fix.md::.changeset/linked-fix.md is a symlink",
		);
	});

	function enterPreRelease(cwd: string) {
		write(
			cwd,
			".changeset/pre.json",
			JSON.stringify({
				mode: "pre",
				tag: "beta",
				initialVersions: { "pkg-a": "1.0.0" },
				changesets: [],
			}),
		);
	}

	it("rejects .changeset/pre.json targeting main", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-a": "patch" }));
		enterPreRelease(cwd);

		const { exitCode, output } = verify(cwd);

		expect(exitCode).toBe(1);
		expect(output).toContain("::error file=.changeset/pre.json::");
	});

	it("accepts .changeset/pre.json targeting next", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-fix.md", changeset({ "pkg-a": "patch" }));
		enterPreRelease(cwd);

		expect(verify(cwd, { baseRef: "next" })).toMatchObject({ exitCode: 0 });
	});

	it("validates changesets under the skip label", () => {
		const cwd = createRepository();
		changeSource(cwd);
		write(cwd, ".changeset/new-feature.md", changeset({ "pkg-a": "minor" }));

		const { exitCode, output } = verify(cwd, { skipChangeset: true });

		expect(exitCode).toBe(1);
		expect(output).toContain("::error file=.changeset/new-feature.md::");
	});
});
